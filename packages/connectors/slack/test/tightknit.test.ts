import type { BackfillPage, ConnectorContext } from '@ocmgr/core';
import { expect, it } from 'vitest';
import { fakeTightknit, sitePost } from '../../tightknit/test/fake-tightknit.js';
import { UNCLASSIFIED_ACTORS_WARNING } from '../src/actors.js';
import { createSlackApiConnector, SlackApiConfig, SlackApiCursor } from '../src/index.js';
import { fakeSlack } from './fake-slack.js';

it('parses every pre-companion cursor shape', () => {
  for (const stream of ['users', 'members', 'history'])
    expect(
      SlackApiCursor.parse({
        stream,
        cursor: 'next',
        channelIndex: 2,
        channels: [{ id: 'C1', name: 'general' }],
      }),
    ).toEqual({
      stream,
      cursor: 'next',
      channelIndex: 2,
      channels: [{ id: 'C1', name: 'general' }],
    });
});
it('never calls Tightknit when disabled or missing the key, including a saved companion cursor', async () => {
  for (const enabled of [false, true])
    for (const key of [false, true]) {
      if (enabled && key) continue;
      const slack = fakeSlack();
      const ctx: ConnectorContext<SlackApiConfig> = {
        connectionId: 'c',
        ingestRunId: 'r',
        config: SlackApiConfig.parse({ pacing: 0, tightknit: { enabled } }),
        credentials: { token: 'fake', ...(key ? { tightknitApiKey: 'fake' } : {}) },
        now: () => '2026-09-30T00:00:00Z',
      };
      const connector = createSlackApiConnector({
        fetch: async (input, init) => {
          expect(String(input)).not.toContain('tightknit');
          return slack.fetch(input, init);
        },
        sleep: async () => {},
      });
      let cursor: SlackApiCursor | null = null;
      do {
        const page = await connector.backfill(ctx, cursor);
        cursor = page.nextCursor;
      } while (cursor);
      expect(
        (await connector.backfill(ctx, SlackApiCursor.parse({ stream: 'tightknit' }))).nextCursor,
      ).toBeNull();
      expect((await connector.verify(ctx)).ok).toBe(true);
    }
});
it('keeps the companion inside the Slack connection channel boundary', async () => {
  // Slack reads only public, unarchived, selected channels (history and the
  // Events API alike). A Tightknit feed mirrors one Slack channel, so its posts
  // may only land where the connection would have read that channel itself.
  const fake = await fakeTightknit();
  const slack = fakeSlack();
  try {
    const [general] = fake.feeds;
    if (!general) throw new Error('fixture feed missing');
    Object.assign(general, { slack_channel_id: 'C0GENERAL', slack_channel_name: 'general' });
    for (const [id, channel, name] of [
      ['secret', 'G0SECRET', 'founders'],
      ['random', 'C0RANDOM', 'random'],
      ['elsewhere', 'C0NOTINSLACK', 'elsewhere'],
    ] as const) {
      fake.feeds.push({
        id,
        slack_channel_id: channel,
        slack_channel_name: name,
        slack_channel_is_private: channel.startsWith('G'),
        label: name,
        is_archived: false,
        is_unlisted: false,
      });
      fake.postsByFeed.set(id, [sitePost(`post-${id}`)]);
    }
    const connector = createSlackApiConnector({
      fetch: (input, init) =>
        String(input).startsWith('https://api.tightknit.ai')
          ? fake.fetch(input, init)
          : slack.fetch(input, init),
      sleep: async () => {},
    });
    const ctx: ConnectorContext<SlackApiConfig> = {
      connectionId: 'c',
      ingestRunId: 'r',
      config: SlackApiConfig.parse({
        pacing: 0,
        channels: ['general'],
        tightknit: { enabled: true },
      }),
      credentials: { token: 'fake', tightknitApiKey: 'fake' },
      now: () => '2026-09-30T00:00:00Z',
      knownIdentityExternalIds: async () => new Set(['U1']),
    };
    let cursor: SlackApiCursor | null = null;
    const companion = [];
    do {
      const page = await connector.backfill(ctx, cursor);
      if (cursor?.stream === 'tightknit') companion.push(...page.activities);
      cursor = page.nextCursor;
      ctx.pieceStore = page.pieceStore ?? {};
    } while (cursor);
    expect(companion.map((a) => a.externalId)).toEqual(['msg:C0GENERAL:1790000000.000005']);
    for (const id of ['secret', 'random', 'elsewhere'])
      expect(fake.requests.some((r) => r.pathname.includes(`/feeds/${id}/`))).toBe(false);
  } finally {
    await fake.close();
  }
});
it('reports companion permissions beside Slack verification and enters it after Slack streams', async () => {
  const fake = await fakeTightknit();
  const slack = fakeSlack();
  // The fixture feed mirrors a channel this fake Slack workspace actually has.
  Object.assign(fake.feeds[0] ?? {}, { slack_channel_id: 'C0GENERAL' });
  try {
    const connector = createSlackApiConnector({
      fetch: (input, init) =>
        String(input).startsWith('https://api.tightknit.ai')
          ? fake.fetch(input, init)
          : slack.fetch(input, init),
      sleep: async () => {},
    });
    const ctx: ConnectorContext<SlackApiConfig> = {
      connectionId: 'c',
      ingestRunId: 'r',
      config: SlackApiConfig.parse({ pacing: 0, tightknit: { enabled: true } }),
      credentials: { token: 'fake', tightknitApiKey: 'fake' },
      now: () => '2026-09-30T00:00:00Z',
      knownIdentityExternalIds: async () => new Set(['U1']),
    };
    expect(await connector.verify(ctx)).toMatchObject({
      ok: true,
      details: { tightknit: { ok: true, feeds: 2, permissions: ['feeds:read', 'posts:read'] } },
    });
    let cursor: SlackApiCursor | null = null;
    const companion = [];
    do {
      const page = await connector.backfill(ctx, cursor);
      if (cursor?.stream === 'tightknit') companion.push(...page.activities);
      cursor = page.nextCursor;
      ctx.pieceStore = page.pieceStore ?? {};
    } while (cursor);
    expect(companion).toHaveLength(1);
  } finally {
    await fake.close();
  }
});
it('accepts only the nested tightknit config, and refuses a dotted or misspelt key instead of dropping it', () => {
  // The setup input `tightknit.enabled` must be nested on every surface.
  // Silently dropping a literal dotted key would leave the companion off.
  expect(SlackApiConfig.parse({ tightknit: { enabled: true } }).tightknit).toEqual({
    enabled: true,
  });
  const dotted = SlackApiConfig.safeParse({ 'tightknit.enabled': true });
  expect(dotted.success).toBe(false);
  expect(dotted.error?.issues[0]?.message).toContain('{"tightknit":{"enabled":…}}');
  for (const typo of [{ histroy: true }, { tightknit: { enable: true } }])
    expect(SlackApiConfig.safeParse(typo).error?.issues[0]).toMatchObject({
      code: 'unrecognized_keys',
    });
  const input = createSlackApiConnector().setup.inputs.find((i) => i.name === 'tightknit.enabled');
  expect(input?.description).toContain('{"tightknit":{"enabled":true}}');
});

it('reclassifies legacy companion actors in bounded resumable batches, preserving human activity only', async () => {
  const fake = await fakeTightknit({ pageSize: 50 });
  const slack = fakeSlack();
  Object.assign(fake.feeds[0] ?? {}, { slack_channel_id: 'C0GENERAL' });
  const humans = Array.from({ length: 45 }, (_, i) => `UACTOR${i}`);
  fake.posts.splice(
    0,
    fake.posts.length,
    ...[...humans, 'UBOT'].map((id, i) =>
      sitePost(`post-${i}`, {
        author: { slack_user_id: id },
        slack_message: { message_ts: 1790000000 + i },
      }),
    ),
    sitePost('no-author', {
      author: { slack_user_id: null },
      slack_message: { message_ts: 1790000100 },
    }),
  );
  let lookups = 0;
  const fetcher: typeof fetch = async (input, init) => {
    if (String(input).startsWith('https://api.tightknit.ai')) return fake.fetch(input, init);
    if (String(input).endsWith('/users.info')) {
      lookups++;
      const id = new URLSearchParams(String(init?.body)).get('user');
      return Response.json({
        ok: true,
        user: { id, name: `profile-${id}`, is_bot: id === 'UBOT' },
      });
    }
    return slack.fetch(input, init);
  };
  const known = new Set(['UBOT']); // legacy bot in the graph is not trusted
  const context: ConnectorContext<SlackApiConfig> = {
    connectionId: 'c',
    ingestRunId: 'r',
    config: SlackApiConfig.parse({ pacing: 0, teamId: 'T0ACME', tightknit: { enabled: true } }),
    credentials: { token: 'fake', tightknitApiKey: 'fake' },
    now: () => '2026-10-31T00:00:00Z',
    knownIdentityExternalIds: async (ids) => new Set(ids.filter((id) => known.has(id))),
  };
  let cursor: SlackApiCursor | null = SlackApiCursor.parse({
    stream: 'tightknit',
    channels: [{ id: 'C0GENERAL', name: 'general' }],
  });
  const activities = [];
  const threads = [];
  try {
    for (let n = 0; n < 10 && cursor; n++) {
      const before = lookups;
      const page = await createSlackApiConnector({
        fetch: fetcher,
        sleep: async () => {},
      }).backfill(context, cursor);
      expect(lookups - before).toBeLessThanOrEqual(20);
      for (const fragment of page.fragments) known.add(fragment.externalId);
      activities.push(...page.activities);
      threads.push(...(page.threads ?? []));
      if (page.nextCursor?.classificationPass) {
        expect(page.activities).toEqual([]);
        expect(page.nextCursor.tightknit).toEqual(cursor.tightknit);
        expect(JSON.stringify(page.nextCursor)).not.toContain('UACTOR');
      }
      context.pieceStore = JSON.parse(JSON.stringify(page.pieceStore));
      cursor = page.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(activities.map((a) => a.identityExternalId).sort()).toEqual([...humans].sort());
    expect(threads.length).toBeGreaterThan(0);
    expect(threads.filter((t) => t.rootExternalId === null)).toHaveLength(1);
    expect(threads.every((t) => t.rootExternalId !== 'UBOT')).toBe(true);
    expect(lookups).toBeGreaterThan(46); // bounded transient profile re-hydration
    expect(lookups).toBeLessThanOrEqual(96);
  } finally {
    await fake.close();
  }
});

it('steps past a site post whose author Slack no longer describes, whether or not the cache knew them', async () => {
  const fake = await fakeTightknit({ pageSize: 50 });
  const slack = fakeSlack();
  Object.assign(fake.feeds[0] ?? {}, { slack_channel_id: 'C0GENERAL' });
  fake.posts.splice(
    0,
    fake.posts.length,
    ...['UGONE', 'UCACHED', 'U1ALICE'].map((id, i) =>
      sitePost(`post-${i}`, {
        author: { slack_user_id: id },
        slack_message: { message_ts: 1790000000 + i },
      }),
    ),
  );
  const context: ConnectorContext<SlackApiConfig> = {
    connectionId: 'c',
    ingestRunId: 'r',
    config: SlackApiConfig.parse({ pacing: 0, teamId: 'T0ACME', tightknit: { enabled: true } }),
    credentials: { token: 'fake', tightknitApiKey: 'fake' },
    now: () => '2026-10-31T00:00:00.000Z',
    knownIdentityExternalIds: async () => new Set(),
    pieceStore: {
      'slack:actors': {
        connectionId: 'c',
        teamId: 'T0ACME',
        entries: { UCACHED: { human: true, checkedAt: '2026-10-31T00:00:00.000Z' } },
      },
    },
  };
  const connector = createSlackApiConnector({
    fetch: (input, init) =>
      String(input).startsWith('https://api.tightknit.ai')
        ? fake.fetch(input, init)
        : slack.fetch(input, init),
    sleep: async () => {},
  });
  try {
    let cursor: SlackApiCursor | null = SlackApiCursor.parse({
      stream: 'tightknit',
      channels: [{ id: 'C0GENERAL', name: 'general' }],
    });
    const actors: string[] = [];
    const warnings: string[] = [];
    for (let n = 0; n < 10 && cursor; n++) {
      const page: BackfillPage<SlackApiCursor> = await connector.backfill(context, cursor);
      actors.push(
        ...page.fragments.map((f) => f.externalId),
        ...page.activities.map((a) => a.identityExternalId),
      );
      warnings.push(...(page.warnings ?? []));
      context.pieceStore = JSON.parse(JSON.stringify(page.pieceStore));
      cursor = page.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(warnings).toContain(UNCLASSIFIED_ACTORS_WARNING);
    expect(actors).toContain('U1ALICE');
    expect(actors).not.toContain('UGONE');
    expect(actors).not.toContain('UCACHED');
  } finally {
    await fake.close();
  }
});
