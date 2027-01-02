import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { ACTOR_CACHE_LIMIT, SLACK_ACTORS, UNCLASSIFIED_ACTORS_WARNING } from '../src/actors.js';
import { createSlackApiConnector } from '../src/api.js';
import { SlackApiConfig, SlackApiCursor } from '../src/api-config.js';
import { fakeSlack } from './fake-slack.js';

const NOW = '2026-10-31T12:00:00.000Z';
const ctx = (): ConnectorContext<SlackApiConfig> => ({
  connectionId: 'connection-a',
  ingestRunId: 'run-a',
  config: SlackApiConfig.parse({ teamId: 'TA', pacing: 0, profileFields: false }),
  credentials: { token: 'test-token' },
  now: () => NOW,
});
const cursor = () =>
  SlackApiCursor.parse({
    stream: 'members',
    channelIndex: 0,
    cursor: null,
    channels: [{ id: 'C1', name: 'test' }],
  });
function harness(ids: string[], botIds = new Set(['UBOT'])) {
  const calls: string[] = [];
  let team = 'TA';
  let missing = false;
  let limited = false;
  let limitedId: string | undefined;
  let apiError: string | undefined;
  let apiErrorId: string | undefined;
  const fetcher: typeof fetch = async (input, init) => {
    const method = String(input).split('/').at(-1) ?? '';
    const params = new URLSearchParams(String(init?.body));
    calls.push(method);
    if (method === 'users.info' && (limited || params.get('user') === limitedId))
      return new Response('', { status: 429, headers: { 'retry-after': '7' } });
    if (method === 'users.info' && apiError && (!apiErrorId || params.get('user') === apiErrorId))
      return new Response(JSON.stringify({ ok: false, error: apiError }));
    const data =
      method === 'auth.test'
        ? { team_id: team }
        : method === 'conversations.members'
          ? { members: ids }
          : method === 'conversations.info'
            ? {
                channel: {
                  id: 'C1',
                  name: 'test',
                  is_channel: true,
                  is_private: false,
                  is_archived: false,
                },
              }
            : method === 'users.info'
              ? {
                  user: {
                    id: params.get('user'),
                    ...(missing ? {} : { is_bot: botIds.has(params.get('user') ?? '') }),
                    ...(params.get('user') === 'UAPP' ? { is_app_user: true } : {}),
                  },
                }
              : {};
    return new Response(JSON.stringify({ ok: true, ...data }), {
      headers: { 'content-type': 'application/json' },
    });
  };
  const connector = () =>
    createSlackApiConnector({ fetch: fetcher, now: () => Date.parse(NOW), maxRetries: 0 });
  return {
    connector,
    calls,
    setLimitedId: (value: string | undefined) => {
      limitedId = value;
    },
    setApiError: (value: string | undefined, id?: string) => {
      apiError = value;
      apiErrorId = id;
    },
    setTeam: (value: string) => {
      team = value;
    },
    setMissing: (value: boolean) => {
      missing = value;
    },
    setLimited: (value: boolean) => {
      limited = value;
    },
  };
}

describe('Slack actor classification across API entry points', () => {
  it.each(['users', 'members'] as const)(
    'keeps the %s page when Slack repeats its cursor despite fresh actor evidence',
    async (stream) => {
      const context = ctx();
      const user = { id: 'UNEW', name: 'ada', is_bot: false, profile: { real_name: 'Ada' } };
      const connector = createSlackApiConnector({
        fetch: async (input) => {
          const method = new URL(String(input)).pathname.split('/').at(-1);
          if (method === 'auth.test') return Response.json({ ok: true, team_id: 'TA' });
          if (method === 'conversations.info')
            return Response.json({
              ok: true,
              channel: {
                id: 'C1',
                name: 'test',
                is_channel: true,
                is_private: false,
                is_archived: false,
              },
            });
          if (method === 'users.info') return Response.json({ ok: true, user });
          return Response.json({
            ok: true,
            members: stream === 'users' ? [user] : [user.id],
            response_metadata: { next_cursor: 'again' },
          });
        },
      });
      const at = { ...cursor(), stream, cursor: 'again' };
      await expect(connector.backfill(context, at)).rejects.toMatchObject({
        message: expect.stringContaining('cursor did not advance'),
        page: {
          nextCursor: at,
          pieceStore: { [SLACK_ACTORS]: { entries: { UNEW: { checkedAt: NOW } } } },
          ...(stream === 'users'
            ? {
                fragments: expect.arrayContaining([
                  expect.objectContaining({ externalId: user.id }),
                ]),
              }
            : { activities: [{ externalId: 'member:C1:UNEW' }] }),
        },
      });
    },
  );
  it('excludes ID-only bot memberships and persists classification across a new process', async () => {
    const h = harness(['UHUMAN', 'UBOT', 'USLACKBOT']);
    const context = ctx();
    const first = await h.connector().backfill(context, cursor());
    expect(first.activities.map((a) => a.identityExternalId)).toEqual(['UHUMAN']);
    expect(h.calls.filter((m) => m === 'users.info')).toHaveLength(2);
    context.pieceStore = JSON.parse(JSON.stringify(first.pieceStore));
    const again = await h.connector().backfill(context, cursor());
    expect(again.activities.map((a) => a.identityExternalId)).toEqual(['UHUMAN']);
    expect(h.calls.filter((m) => m === 'users.info')).toHaveLength(2);
    expect(JSON.stringify(context.pieceStore)).not.toContain('test-token');
  });

  it('checkpoints bounded lookup pages without advancing the membership page or dropping humans', async () => {
    const ids = Array.from({ length: 45 }, (_, i) => `U${i}`);
    const h = harness([...ids, 'UBOT']);
    const context = ctx();
    let at = cursor();
    const all = [];
    for (let page = 0; page < 5; page++) {
      const before = h.calls.filter((m) => m === 'users.info').length;
      const result = await h.connector().backfill(context, at);
      expect(h.calls.filter((m) => m === 'users.info').length - before).toBeLessThanOrEqual(20);
      context.pieceStore = JSON.parse(JSON.stringify(result.pieceStore));
      all.push(...result.activities);
      if (!result.nextCursor) break;
      expect(result.activities).toEqual([]);
      expect(result.nextCursor.stream).toBe('members');
      expect(result.nextCursor.cursor).toBeNull();
      expect(JSON.stringify(result.nextCursor)).not.toMatch(/U[0-9]|UBOT/);
      at = SlackApiCursor.parse(JSON.parse(JSON.stringify(result.nextCursor)));
    }
    expect(all.map((a) => a.identityExternalId)).toEqual(ids);
    expect(h.calls.filter((m) => m === 'conversations.members')).toHaveLength(3);
  });

  it('retries missing classification metadata and rate limits without acknowledging the page', async () => {
    const h = harness(['UHUMAN']);
    const context = { ...ctx(), deferRateLimits: true };
    h.setMissing(true);
    await expect(h.connector().backfill(context, cursor())).rejects.toThrow(
      'incomplete account classification',
    );
    h.setMissing(false);
    h.setLimited(true);
    await expect(h.connector().backfill(context, cursor())).rejects.toMatchObject({
      retryAfterSeconds: 7,
    });
    h.setLimited(false);
    expect((await h.connector().backfill(context, cursor())).activities).toHaveLength(1);
  });

  it('does not trust another connection, another token workspace, expired or legacy graph classifications', async () => {
    const h = harness(['UBOT']);
    const context = ctx();
    context.knownIdentityExternalIds = async () => new Set(['UBOT']);
    context.pieceStore = {
      [SLACK_ACTORS]: {
        connectionId: 'other-connection',
        teamId: 'TA',
        entries: { UBOT: { human: true, checkedAt: NOW } },
      },
    };
    expect((await h.connector().backfill(context, cursor())).activities).toEqual([]);
    context.pieceStore = {
      [SLACK_ACTORS]: {
        connectionId: context.connectionId,
        teamId: 'TA',
        entries: { UBOT: { human: true, checkedAt: '2026-10-01T00:00:00.000Z' } },
      },
    };
    expect((await h.connector().backfill(context, cursor())).activities).toEqual([]);
    h.setTeam('TB');
    await expect(h.connector().backfill(context, cursor())).rejects.toThrow('configured workspace');
  });

  it.each(['member_joined_channel', 'reaction_added', 'message'])(
    'excludes ID-only bot %s webhooks and preserves human replies',
    async (type) => {
      const h = harness([]);
      const context = { ...ctx(), webhookVerified: true };
      const event = {
        type,
        user: 'UBOT',
        channel: 'C1',
        channel_type: 'channel',
        ts: '1793448000.000001',
        thread_ts: '1793447900.000001',
        event_ts: '1793448000.000001',
        reaction: 'thumbsup',
        item: { channel: 'C1', ts: '1793447900.000001' },
      };
      const request = (user: string) => ({
        method: 'POST',
        url: 'https://ocmgr.test/webhooks/slack/connection-a',
        headers: {},
        rawBody: JSON.stringify({
          type: 'event_callback',
          team_id: 'TA',
          event_id: `Ev-${user}`,
          event: { ...event, user },
        }),
      });
      const bot = await h.connector().handleWebhook?.(context, request('UBOT'));
      expect(bot?.activities).toEqual([]);
      expect(bot?.fragments).toEqual([]);
      // Read-only: a store here would bump the revision every other writer fences on.
      expect(bot?.pieceStore).toBeUndefined();
      const human = await h.connector().handleWebhook?.(context, request('UHUMAN'));
      expect(human?.activities).toHaveLength(1);
      expect(human?.activities[0]?.identityExternalId).toBe('UHUMAN');
      expect(human?.pieceStore).toBeUndefined();
      if (type === 'message')
        expect(human?.activities[0]?.payload.thread_ts).toBe('1793447900.000001');
    },
  );
  it('does not advance or acknowledge a partially classified page when Slack rate limits midway', async () => {
    const h = harness(['U1', 'U2', 'UBOT']);
    const context = { ...ctx(), deferRateLimits: true };
    const original = JSON.stringify(cursor());
    h.setLimitedId('U2');
    await expect(h.connector().backfill(context, cursor())).rejects.toMatchObject({
      retryAfterSeconds: 7,
    });
    expect(context.pieceStore).toBeUndefined();
    expect(JSON.stringify(cursor())).toBe(original);
    h.setLimitedId(undefined);
    const replay = await h.connector().backfill(context, cursor());
    expect(replay.activities.map((a) => a.identityExternalId)).toEqual(['U1', 'U2']);
    expect(h.calls.filter((m) => m === 'conversations.members')).toHaveLength(2);
  });

  // An account Slack will not describe is never assumed to be a person or a
  // bot. A removed account returns the same code on every retry, so holding
  // the page would stop the source without recovering anything.
  it.each(['user_not_found', 'user_not_visible'])(
    'advances past a %s account: excludes it with a warning and keeps the humans',
    async (error) => {
      const h = harness(['UHUMAN', 'UGONE', 'UOTHER']);
      const context = ctx();
      h.setApiError(error, 'UGONE');
      const page = await h.connector().backfill(context, cursor());
      expect(page.activities.map((a) => a.identityExternalId)).toEqual(['UHUMAN', 'UOTHER']);
      expect(page.nextCursor?.classificationPass).toBeUndefined();
      expect(page.stats.unclassifiedActors).toBe(1);
      expect(page.stats.excludedNonHumanActivities).toBe(1);
      expect(page.warnings).toContain(UNCLASSIFIED_ACTORS_WARNING);
      expect(JSON.stringify(page.warnings)).not.toContain('UGONE');
      // Unclassified rather than a bot, and Slack is asked again after the TTL.
      expect(page.pieceStore?.[SLACK_ACTORS]).toMatchObject({
        entries: { UGONE: { human: false, unavailable: true }, UHUMAN: { human: true } },
      });
      context.pieceStore = JSON.parse(JSON.stringify(page.pieceStore));
      const before = h.calls.filter((m) => m === 'users.info').length;
      const again = await h.connector().backfill(context, cursor());
      expect(again.activities.map((a) => a.identityExternalId)).toEqual(['UHUMAN', 'UOTHER']);
      expect(again.warnings).toContain(UNCLASSIFIED_ACTORS_WARNING);
      expect(h.calls.filter((m) => m === 'users.info').length).toBe(before);
    },
  );

  it('settles a page with more unavailable accounts than one pass may look up', async () => {
    const gone = Array.from({ length: 45 }, (_, i) => `UGONE${i}`);
    const h = harness([...gone, 'UHUMAN']);
    const context = ctx();
    h.setApiError('user_not_found');
    let at: SlackApiCursor | null = cursor();
    let pages = 0;
    const rows = [];
    let last: Awaited<ReturnType<ReturnType<typeof h.connector>['backfill']>> | undefined;
    while (at && pages++ < 5) {
      last = await h.connector().backfill(context, at);
      rows.push(...last.activities);
      context.pieceStore = JSON.parse(JSON.stringify(last.pieceStore));
      if (last.nextCursor?.classificationPass === undefined) break;
      at = SlackApiCursor.parse(JSON.parse(JSON.stringify(last.nextCursor)));
    }
    expect(last?.nextCursor?.classificationPass).toBeUndefined();
    expect(last?.stats.unclassifiedActors).toBe(46);
    expect(rows).toEqual([]);
    expect(pages).toBe(3);
  });

  it.each(['missing_scope', 'invalid_auth', 'internal_error'])(
    'still holds the page on %s, which says nothing about the one account',
    async (error) => {
      const h = harness(['UHUMAN']);
      const context = ctx();
      h.setApiError(error);
      await expect(h.connector().backfill(context, cursor())).rejects.toThrow(error);
      expect(context.pieceStore).toBeUndefined();
      h.setApiError(undefined);
      expect((await h.connector().backfill(context, cursor())).activities).toHaveLength(1);
    },
  );

  it('takes a delivery from a removed account as nothing to import, not a failed receipt', async () => {
    const h = harness([]);
    h.setApiError('user_not_found');
    const result = await h.connector().handleWebhook?.(
      { ...ctx(), webhookVerified: true },
      {
        method: 'POST',
        url: 'https://ocmgr.test/webhooks/slack/connection-a',
        headers: {},
        rawBody: JSON.stringify({
          type: 'event_callback',
          team_id: 'TA',
          event_id: 'Ev-gone',
          event: {
            type: 'message',
            user: 'UGONE',
            channel: 'C1',
            channel_type: 'channel',
            ts: '1793448000.000001',
          },
        }),
      },
    );
    expect(result?.activities).toEqual([]);
    expect(result?.fragments).toEqual([]);
  });

  it('remembers the workspace per connection and token but refreshes channel access', async () => {
    const h = harness([]);
    const connector = h.connector();
    const deliver = (context: ConnectorContext<SlackApiConfig>, ts: string) =>
      connector.handleWebhook?.(
        { ...context, webhookVerified: true },
        {
          method: 'POST',
          url: 'https://ocmgr.test/webhooks/slack/connection-a',
          headers: {},
          rawBody: JSON.stringify({
            type: 'event_callback',
            team_id: 'TA',
            event_id: `Ev-${ts}`,
            event: {
              type: 'message',
              user: 'UHUMAN',
              channel: 'C1',
              channel_type: 'channel',
              ts,
            },
          }),
        },
      );
    const count = (method: string) => h.calls.filter((m) => m === method).length;
    expect((await deliver(ctx(), '1793448000.000001'))?.activities).toHaveLength(1);
    expect((await deliver(ctx(), '1793448000.000002'))?.activities).toHaveLength(1);
    expect([count('auth.test'), count('conversations.info')]).toEqual([1, 2]);
    // A rotated token starts again rather than trusting the old token's answers.
    const rotated = { ...ctx(), credentials: { token: 'rotated-token' } };
    expect((await deliver(rotated, '1793448000.000003'))?.activities).toHaveLength(1);
    expect([count('auth.test'), count('conversations.info')]).toEqual([2, 3]);
    // Even the same credential must not share answers across connections/tenants.
    const other = { ...ctx(), connectionId: 'connection-b' };
    expect((await deliver(other, '1793448000.000004'))?.activities).toHaveLength(1);
    expect([count('auth.test'), count('conversations.info')]).toEqual([3, 4]);
  });

  it('rejects an over-cap page with operator guidance before any classification or watermark advance', async () => {
    const h = harness(Array.from({ length: 1001 }, (_, i) => `U${i}`));
    const context = ctx();
    await expect(h.connector().backfill(context, cursor())).rejects.toThrow(
      'Reduce messagesPerPage or membersPerPage',
    );
    expect(h.calls.filter((m) => m === 'users.info')).toEqual([]);
    expect(context.pieceStore).toBeUndefined();
  });

  it('rejects oversized, wrong-workspace and future-dated caches before trusting classifications', async () => {
    const h = harness(['UBOT']);
    for (const cache of [
      { teamId: 'TB', entries: { UBOT: { human: true, checkedAt: NOW } } },
      { teamId: 'TA', entries: { UBOT: { human: true, checkedAt: '2027-01-01T00:00:00.000Z' } } },
      {
        teamId: 'TA',
        entries: Object.fromEntries(
          Array.from({ length: ACTOR_CACHE_LIMIT + 1 }, (_, i) => [
            i ? `U${i}` : 'UBOT',
            { human: true, checkedAt: NOW },
          ]),
        ),
      },
    ]) {
      const context = ctx();
      context.pieceStore = { [SLACK_ACTORS]: { connectionId: context.connectionId, ...cache } };
      const result = await h.connector().backfill(context, cursor());
      expect(result.activities).toEqual([]);
      expect(Buffer.byteLength(JSON.stringify(result.pieceStore))).toBeLessThan(400 * 1024);
    }
    expect(h.calls.filter((m) => m === 'users.info')).toHaveLength(3);
  });
  it('keeps an already-resolved person when a full cache evicts unrelated actors', async () => {
    const h = harness(['UOLDEST', 'UNEW']);
    const context = ctx();
    context.pieceStore = {
      [SLACK_ACTORS]: {
        connectionId: context.connectionId,
        teamId: 'TA',
        entries: Object.fromEntries(
          Array.from({ length: ACTOR_CACHE_LIMIT }, (_, i) => [
            i ? `UCACHED${i}` : 'UOLDEST',
            { human: true, checkedAt: NOW },
          ]),
        ),
      },
    };
    const result = await h.connector().backfill(context, cursor());
    expect(result.activities.map((a) => a.identityExternalId)).toEqual(['UOLDEST', 'UNEW']);
    expect(h.calls.filter((m) => m === 'users.info')).toHaveLength(1);
  });

  it('lets full user metadata overrule a formerly human cache entry on a bot user_change, without writing the cache', async () => {
    const h = harness([]);
    const context = { ...ctx(), webhookVerified: true };
    context.pieceStore = {
      [SLACK_ACTORS]: {
        connectionId: context.connectionId,
        teamId: 'TA',
        entries: { UBOT: { human: true, checkedAt: NOW } },
      },
    };
    const result = await h.connector().handleWebhook?.(context, {
      method: 'POST',
      url: 'https://ocmgr.test/webhooks/slack/c',
      headers: {},
      rawBody: JSON.stringify({
        type: 'event_callback',
        team_id: 'TA',
        event_id: 'Ev-changed',
        event: { type: 'user_change', user: { id: 'UBOT', is_bot: true } },
      }),
    });
    expect(result?.fragments).toEqual([]);
    expect(result?.activities).toEqual([]);
    expect(result?.pieceStore).toBeUndefined();
    expect(h.calls).toEqual(['auth.test']);
  });

  it('reads the cache by the processing clock, so a delayed webhook keeps newer entries', async () => {
    const h = harness([]);
    const context: ConnectorContext<SlackApiConfig> = {
      ...ctx(),
      webhookVerified: true,
      now: () => '2026-10-31T11:00:00.000Z', // when the delivery was observed
      processingNow: () => NOW,
      pieceStore: {
        [SLACK_ACTORS]: {
          connectionId: 'connection-a',
          teamId: 'TA',
          entries: { UHUMAN: { human: true, checkedAt: '2026-10-31T11:30:00.000Z' } },
        },
      },
    };
    const result = await h.connector().handleWebhook?.(context, {
      method: 'POST',
      url: 'https://ocmgr.test/webhooks/slack/connection-a',
      headers: {},
      rawBody: JSON.stringify({
        type: 'event_callback',
        team_id: 'TA',
        event_id: 'Ev-late',
        event: {
          type: 'message',
          user: 'UHUMAN',
          channel: 'C1',
          channel_type: 'channel',
          ts: '1793448000.000001',
        },
      }),
    });
    expect(result?.activities).toHaveLength(1);
    expect(h.calls).not.toContain('users.info');
  });

  it('filters bot authors and reactors in history and replies while preserving human replies to bot roots', async () => {
    const fake = fakeSlack();
    fake.history.C0GENERAL = [
      {
        type: 'message',
        user: 'B1BOT',
        text: 'bot https://example.com/bot',
        ts: '1793447000.000001',
        reply_count: 1,
      },
      {
        type: 'message',
        user: 'U1ALICE',
        text: 'human',
        ts: '1793447100.000001',
        reactions: [{ name: 'wave', users: ['B1BOT', 'U2BOB'], count: 2 }],
      },
    ];
    fake.threads['C0GENERAL:1793447000.000001'] = [
      { type: 'message', user: 'B1BOT', ts: '1793447000.000001', reply_count: 1 },
      {
        type: 'message',
        user: 'U3CHRIS',
        text: 'human reply',
        ts: '1793447200.000001',
        thread_ts: '1793447000.000001',
      },
      {
        type: 'message',
        user: 'B1BOT',
        text: 'bot reply',
        ts: '1793447300.000001',
        thread_ts: '1793447000.000001',
      },
    ];
    const context = ctx();
    context.config = SlackApiConfig.parse({
      teamId: 'T0ACME',
      pacing: 0,
      history: true,
      profileFields: false,
    });
    let at: SlackApiCursor | null = SlackApiCursor.parse({
      stream: 'history',
      channels: [{ id: 'C0GENERAL', name: 'general' }],
    });
    const rows = [];
    const fragments = [];
    for (let i = 0; i < 5 && at; i++) {
      const result = await createSlackApiConnector({
        fetch: fake.fetch,
        sleep: async () => {},
      }).backfill(context, at);
      rows.push(...result.activities);
      fragments.push(...result.fragments);
      context.pieceStore = JSON.parse(JSON.stringify(result.pieceStore));
      at = result.nextCursor;
    }
    expect(at).toBeNull();
    expect(rows.map((a) => a.identityExternalId).sort()).toEqual(['U1ALICE', 'U2BOB', 'U3CHRIS']);
    expect(fragments.every((f) => f.externalId !== 'B1BOT')).toBe(true);
    expect(rows.find((a) => a.identityExternalId === 'U3CHRIS')?.payload.thread_ts).toBe(
      '1793447000.000001',
    );
  });
  it('finishes a mixed page with more than twenty erased actors without caching tombstones or dropping humans', async () => {
    const erased = new Set(Array.from({ length: 45 }, (_, i) => `UERASED${i}`));
    const humans = Array.from({ length: 25 }, (_, i) => `UHUMAN${i}`);
    const h = harness([...erased, ...humans]);
    const context = ctx();
    context.erasedIdentityExternalIds = async (ids) => new Set(ids.filter((id) => erased.has(id)));
    let at: SlackApiCursor | null = cursor();
    const rows = [];
    for (let i = 0; i < 5 && at; i++) {
      const result = await h.connector().backfill(context, at);
      rows.push(...result.activities);
      context.pieceStore = JSON.parse(JSON.stringify(result.pieceStore));
      expect(JSON.stringify(context.pieceStore)).not.toContain('UERASED');
      at = result.nextCursor;
    }
    expect(at).toBeNull();
    expect(rows.map((a) => a.identityExternalId)).toEqual(humans);
    expect(h.calls.filter((m) => m === 'users.info')).toHaveLength(25);
  });
  it('stops a non-settling provider page with bounded-progress guidance', async () => {
    const h = harness(['UHUMAN']);
    await expect(
      h.connector().backfill(ctx(), { ...cursor(), classificationPass: 100 }),
    ).rejects.toThrow('did not settle');
    expect(h.calls).toEqual([]);
  });
});

it('keeps the activity of a person who authorised the app', async () => {
  const h = harness(['UAPP', 'UBOT']);
  const page = await h.connector().backfill(ctx(), cursor());
  expect(page.activities.map((activity) => activity.identityExternalId)).toEqual(['UAPP']);
});
