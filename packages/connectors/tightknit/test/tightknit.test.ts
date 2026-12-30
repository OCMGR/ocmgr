import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import {
  createTightknitStream,
  Feed,
  Post,
  parsePost,
  postFact,
  slackTimestamp,
  TightknitCursor,
} from '../src/index.js';
import { fakeTightknit, sitePost } from './fake-tightknit.js';

const context = (): ConnectorContext<unknown> => ({
  connectionId: 'c',
  ingestRunId: 'r',
  config: {},
  credentials: { tightknitApiKey: 'fake-key' },
  now: () => '2026-09-30T00:00:00Z',
  knownIdentityExternalIds: async (ids) => new Set(ids.filter((i) => i === 'U1')),
});
it('preserves the documented numeric Slack timestamp including trailing zeroes', () => {
  expect(slackTimestamp(1790000000.000005)).toBe('1790000000.000005');
  expect(slackTimestamp(1790000000.001)).toBe('1790000000.001000');
  expect(slackTimestamp(1790000000)).toBe('1790000000.000000');
  expect(slackTimestamp(undefined)).toBeNull();
});
describe('public Tightknit v0 contract', () => {
  it('finishes a feed deleted mid-walk with a counted warning', async () => {
    const fake = await fakeTightknit();
    try {
      const stream = createTightknitStream({ fetch: fake.fetch, sleep: async () => {} });
      const first = await stream.backfill(context(), null, [{ id: 'C1' }]);
      fake.postsByFeed.delete('feed-1');
      const page = await stream.backfill(context(), first.nextCursor, [{ id: 'C1' }]);
      expect(page.stats.missingFeeds).toBe(1);
      expect(page.warnings).toEqual(['1 Tightknit feed unavailable (404); continuing the walk.']);
      expect(page.nextCursor?.phase).toBe('feeds');
    } finally {
      await fake.close();
    }
  });
  it('skips malformed posts without losing the valid posts or pagination', async () => {
    const fake = await fakeTightknit({ pageSize: 2 });
    try {
      fake.posts.splice(
        0,
        2,
        sitePost('bad', { content_created_at: 'invalid' }),
        sitePost('valid'),
      );
      fake.posts.push(sitePost('later'));
      const stream = createTightknitStream({ fetch: fake.fetch, sleep: async () => {} });
      const first = await stream.backfill(context(), null, [{ id: 'C1' }]);
      const page = await stream.backfill(context(), first.nextCursor, [{ id: 'C1' }]);
      expect(page.activities).toHaveLength(1);
      expect(page.stats.malformedPosts).toBe(1);
      expect(page.warnings).toContain('1 malformed Tightknit post skipped.');
      expect(page.nextCursor?.page).toBe(1);
      expect(JSON.stringify(page.warnings)).not.toContain('PRIVATE');
    } finally {
      await fake.close();
    }
  });
  it('pages feeds and posts, skips Slack-authored content, retains no author fragments or words in payloads', async () => {
    const fake = await fakeTightknit();
    try {
      const stream = createTightknitStream({ fetch: fake.fetch, sleep: async () => {} });
      const ctx = context();
      expect(await stream.verify(ctx)).toEqual({
        ok: true,
        feeds: 2,
        permissions: ['feeds:read', 'posts:read'],
      });
      fake.posts.push(
        sitePost('null', { author: { slack_user_id: null } }),
        sitePost('unknown', { author: { slack_user_id: 'Uunknown' } }),
        sitePost('missing', { slack_message: null }),
      );
      let cursor: TightknitCursor | null = null;
      const activities = [];
      let skipped = 0;
      do {
        const page = await stream.backfill(ctx, cursor, [{ id: 'C1' }]);
        expect(page.fragments).toEqual([]);
        activities.push(...page.activities);
        skipped += page.stats.skipped ?? 0;
        if (page.stats.skipped)
          expect(page.warnings?.[0]).toMatch(/^1 Tightknit site posts skipped/);
        expect(JSON.stringify(page.warnings ?? [])).not.toContain('Uunknown');
        ctx.pieceStore = page.pieceStore ?? {};
        cursor = page.nextCursor
          ? TightknitCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)))
          : null;
      } while (cursor);
      expect(activities).toHaveLength(1);
      expect(skipped).toBe(3);
      expect(activities[0]).toMatchObject({
        externalId: 'msg:C1:1790000000.000005',
        identityExternalId: 'U1',
        source: 'slack',
        type: 'message',
        ref: '#general',
        body: 'PRIVATE SITE WORDS',
      });
      expect(activities[0]?.payload).toEqual({
        channel: 'C1',
        title: 'Title site',
        length: 18,
        origin: 'tightknit_site',
        tightknit_post_id: 'site',
      });
      expect(JSON.stringify(ctx.pieceStore)).not.toContain('PRIVATE');
      expect(JSON.stringify(activities)).not.toContain('private@tightknit.test');
      expect(fake.requests.some((r) => r.pathname.includes('archived/posts'))).toBe(false);
      expect(Post.parse(sitePost('x'))).not.toHaveProperty('author.email');
    } finally {
      await fake.close();
    }
  });
  it('walks past an out-of-order older post to a newer site post, and stops after one wholly older page', async () => {
    // If `sort=newest` orders by created_at, a Slack message Tightknit imports
    // late (old content_created_at, new created_at) sorts
    // ahead of a site post written since the last run. Stopping at the first
    // post older than the mark would skip that site post.
    const fake = await fakeTightknit();
    try {
      const at = (content: string, created = content) => ({
        content_created_at: content,
        created_at: created,
        latest_activity_at: created,
      });
      const ts = (n: number) => ({ slack_message: { message_ts: 1790000000 + n } });
      fake.posts.splice(
        0,
        fake.posts.length,
        sitePost('late-import', {
          source: 'slack',
          ...at('2026-08-01T00:00:00Z', '2026-09-28T00:00:00Z'),
          ...ts(1),
        }),
        sitePost('new-site', { ...at('2026-09-27T00:00:00Z'), ...ts(2) }),
        sitePost('old-1', { source: 'slack', ...at('2026-09-20T00:00:00Z'), ...ts(3) }),
        sitePost('old-2', { ...at('2026-09-19T00:00:00Z'), ...ts(4) }),
        sitePost('old-3', { ...at('2026-09-18T00:00:00Z'), ...ts(5) }),
      );
      const stream = createTightknitStream({ fetch: fake.fetch, sleep: async () => {} });
      const ctx: ConnectorContext<unknown> = {
        ...context(),
        pieceStore: { 'tightknit:watermarks': { 'feed-1': '2026-09-25T00:00:00Z' } },
      };
      let cursor: TightknitCursor | null = null;
      const activities = [];
      do {
        const page = await stream.backfill(ctx, cursor, [{ id: 'C1' }]);
        activities.push(...page.activities);
        ctx.pieceStore = page.pieceStore ?? {};
        cursor = page.nextCursor ? TightknitCursor.parse(page.nextCursor) : null;
      } while (cursor);
      expect(activities.map((a) => a.payload.tightknit_post_id)).toEqual(['new-site']);
      // Not the whole feed: the walk ends on the first wholly older page.
      expect(
        fake.requests
          .filter((r) => r.pathname.endsWith('/feed-1/posts'))
          .map((r) => r.searchParams.get('page')),
      ).toEqual(['0', '1', '2']);
      expect(ctx.pieceStore?.['tightknit:watermarks']).toEqual({
        'feed-1': '2026-09-27T00:00:00Z',
      });
      // A run with nothing newer reads one page and leaves the mark where it was.
      fake.requests.length = 0;
      fake.posts.splice(0, 2);
      cursor = null;
      do {
        const page = await stream.backfill(ctx, cursor, [{ id: 'C1' }]);
        expect(page.activities).toEqual([]);
        ctx.pieceStore = page.pieceStore ?? {};
        cursor = page.nextCursor ? TightknitCursor.parse(page.nextCursor) : null;
      } while (cursor);
      expect(
        fake.requests
          .filter((r) => r.pathname.endsWith('/feed-1/posts'))
          .map((r) => r.searchParams.get('page')),
      ).toEqual(['0']);
      expect(ctx.pieceStore?.['tightknit:watermarks']).toEqual({
        'feed-1': '2026-09-27T00:00:00Z',
      });
    } finally {
      await fake.close();
    }
  });
  it('keeps the first live cutoff across a missing feed, a history walk and later polls', async () => {
    const fake = await fakeTightknit({ pageSize: 50 });
    try {
      const stream = createTightknitStream({ fetch: fake.fetch, sleep: async () => {} });
      const ctx = context();
      const pass = async (baseline: string | null) => {
        const channels = [{ id: 'C1' }];
        const initial = TightknitCursor.parse({ baseline, ignoreMarks: baseline === null });
        const listing = await stream.backfill(ctx, initial, channels);
        const page = await stream.backfill(ctx, listing.nextCursor, channels);
        expect(page.nextCursor).toBeNull();
        ctx.pieceStore = page.pieceStore ?? {};
        return page.activities.map((a) => a.payload.tightknit_post_id);
      };
      const first = '2026-09-21T12:00:00Z';
      const later = '2026-09-25T00:00:00Z';
      fake.postsByFeed.delete('feed-1');
      expect(await pass(first)).toEqual([]);
      fake.postsByFeed.set('feed-1', [
        sitePost('on-cutoff'),
        sitePost('old', {
          content_created_at: '2026-09-21T11:59:59.999Z',
          slack_message: { message_ts: 1790000000.000001 },
        }),
      ]);
      expect(await pass(later)).toEqual(['on-cutoff']);
      expect(await pass(null)).toEqual(['on-cutoff', 'old']);
      expect(await pass(later)).toEqual(['on-cutoff']);
    } finally {
      await fake.close();
    }
  });
  it('prunes watermarks of feeds a whole pass no longer lists: archived, deleted or deselected', async () => {
    // Without pruning, per-feed marks would grow towards the piece store's
    // 1 MB refusal as feeds come and go.
    const fake = await fakeTightknit();
    try {
      const stream = createTightknitStream({ fetch: fake.fetch, sleep: async () => {} });
      const stale = Object.fromEntries(
        Array.from({ length: 500 }, (_, i) => [`gone-${i}`, '2026-01-01T00:00:00Z']),
      );
      const ctx: ConnectorContext<unknown> = {
        ...context(),
        pieceStore: {
          'tightknit:floors': stale,
          'tightknit:watermarks': { ...stale, archived: '2026-01-01T00:00:00Z' },
        },
      };
      const pass = async (channels: { id: string }[]) => {
        let cursor: TightknitCursor | null = null;
        do {
          const page = await stream.backfill(ctx, cursor, channels);
          ctx.pieceStore = page.pieceStore ?? {};
          cursor = page.nextCursor ? TightknitCursor.parse(page.nextCursor) : null;
        } while (cursor);
        return ctx.pieceStore?.['tightknit:watermarks'];
      };
      expect(Object.keys((await pass([{ id: 'C1' }])) as object)).toEqual(['feed-1']);
      // Its channel deselected on the Slack connection, the feed's mark goes too.
      expect(await pass([])).toEqual({});
      expect(ctx.pieceStore?.['tightknit:floors']).toEqual({});
    } finally {
      await fake.close();
    }
  });
  it('stops on the order the page shows, not on activity an old post has had since', async () => {
    // If `sort=newest` orders by content time, an old post with a reply since
    // the mark has a new latest_activity_at. A stop on the latest of all three
    // timestamps would never come on a feed where every page holds one such
    // post, and every run would re-read the whole feed. A timestamp the page
    // itself shows out of order is not the sort key, so it cannot decide the stop.
    const fake = await fakeTightknit({ pageSize: 3 });
    try {
      const ts = (n: number) => ({ slack_message: { message_ts: 1790000000 + n } });
      const day = (d: number) => `2026-09-${String(d).padStart(2, '0')}T00:00:00Z`;
      fake.posts.splice(0, fake.posts.length);
      // Ten pages, newest content first, none newer than the mark (the 25th),
      // one post on each page with a reply on the 29th.
      for (let n = 0; n < 30; n++) {
        const content = day(24 - Math.floor(n / 2));
        fake.posts.push(
          sitePost(`p${n}`, {
            content_created_at: content,
            created_at: content,
            latest_activity_at: n % 3 === 1 ? day(29) : content,
            ...ts(n),
          }),
        );
      }
      const stream = createTightknitStream({ fetch: fake.fetch, sleep: async () => {} });
      const ctx: ConnectorContext<unknown> = {
        ...context(),
        pieceStore: { 'tightknit:watermarks': { 'feed-1': day(25) } },
      };
      let cursor: TightknitCursor | null = null;
      do {
        const page = await stream.backfill(ctx, cursor, [{ id: 'C1' }]);
        ctx.pieceStore = page.pieceStore ?? {};
        cursor = page.nextCursor ? TightknitCursor.parse(page.nextCursor) : null;
      } while (cursor);
      expect(
        fake.requests
          .filter((r) => r.pathname.endsWith('/feed-1/posts'))
          .map((r) => r.searchParams.get('page')),
      ).toEqual(['0']);
      expect(ctx.pieceStore?.['tightknit:watermarks']).toEqual({ 'feed-1': day(25) });
    } finally {
      await fake.close();
    }
  });
  it('still reads on while the page is in order by its latest activity', async () => {
    // The same shape sorted by latest_activity_at: a post created since the
    // mark can sit behind an older post with newer activity, so a page whose
    // activity times are in order (and newer than the mark) is not the end.
    const fake = await fakeTightknit({ pageSize: 2 });
    try {
      const ts = (n: number) => ({ slack_message: { message_ts: 1790000000 + n } });
      fake.posts.splice(
        0,
        fake.posts.length,
        sitePost('old-busy', {
          content_created_at: '2026-09-01T00:00:00Z',
          created_at: '2026-09-01T00:00:00Z',
          latest_activity_at: '2026-09-29T00:00:00Z',
          ...ts(1),
        }),
        sitePost('old-busy-2', {
          content_created_at: '2026-09-02T00:00:00Z',
          created_at: '2026-09-02T00:00:00Z',
          latest_activity_at: '2026-09-28T00:00:00Z',
          ...ts(2),
        }),
        sitePost('new-site', {
          content_created_at: '2026-09-27T00:00:00Z',
          created_at: '2026-09-27T00:00:00Z',
          latest_activity_at: '2026-09-27T00:00:00Z',
          ...ts(3),
        }),
      );
      const stream = createTightknitStream({ fetch: fake.fetch, sleep: async () => {} });
      const ctx: ConnectorContext<unknown> = {
        ...context(),
        pieceStore: { 'tightknit:watermarks': { 'feed-1': '2026-09-25T00:00:00Z' } },
      };
      let cursor: TightknitCursor | null = null;
      const activities = [];
      do {
        const page = await stream.backfill(ctx, cursor, [{ id: 'C1' }]);
        activities.push(...page.activities);
        ctx.pieceStore = page.pieceStore ?? {};
        cursor = page.nextCursor ? TightknitCursor.parse(page.nextCursor) : null;
      } while (cursor);
      expect(activities.map((a) => a.payload.tightknit_post_id)).toContain('new-site');
    } finally {
      await fake.close();
    }
  });
  it('makes no requests without a key', async () => {
    const stream = createTightknitStream({
      fetch: async () => {
        throw new Error('must not call');
      },
    });
    const ctx = { ...context(), credentials: {} };
    expect((await stream.backfill(ctx, null, [{ id: 'C1' }])).nextCursor).toBeNull();
    expect(await stream.verify(ctx)).toMatchObject({ ok: false });
  });
});

describe('thread facts', () => {
  const feed = Feed.parse({
    id: 'feed-1',
    slack_channel_id: 'C1',
    slack_channel_name: 'general',
    label: 'General',
    is_archived: false,
  });
  it('keeps Unicode intact at the fact limits and falls back to the channel ID for a blank name', () => {
    const title = 'a'.repeat(1999);
    const permalink = 'https://example.org/'.padEnd(2047, 'b');
    const post = Post.parse(
      sitePost('edge', {
        title: `${title}📖`,
        slack_message: { message_ts: 1790000000, permalink: `${permalink}📖` },
      }),
    );
    expect(postFact(context(), feed, post)).toMatchObject({ title, url: permalink });
    for (const name of ['  ', '', null]) {
      expect(
        parsePost(context(), { ...feed, slack_channel_name: name }, post, new Set(['U1']))?.ref,
      ).toBe('#C1');
    }
  });
  it('describes the thread of every post, Slack-authored or site-authored, and carries no body', () => {
    for (const source of ['slack', 'site'] as const) {
      const fact = postFact(context(), feed, Post.parse(sitePost(source, { source })));
      expect(fact).toEqual({
        threadRef: 'slack:C1:1790000000.000005',
        title: `Title ${source}`,
        url: null,
        answeredAt: null,
        answerCount: 1,
        origin: source,
        postedAt: '2026-09-21T12:00:00Z',
        rootExternalId: 'U1',
        source: 'tightknit',
      });
      expect(JSON.stringify(fact)).not.toContain('PRIVATE');
      expect(JSON.stringify(fact)).not.toContain('private@tightknit.test');
    }
  });
  it('is answered when an answer is selected, at the observed time, and unkeyable without a ts', () => {
    const answered = Post.parse(
      sitePost('a', {
        selected_answer_message_ids: ['m1'],
        latest_activity_at: '2026-09-22T08:00:00Z',
      }),
    );
    expect(postFact(context(), feed, answered)?.answeredAt).toBe('2026-09-22T08:00:00Z');
    const noActivity = Post.parse(sitePost('b', { selected_answer_message_ids: ['m1'] }));
    expect(postFact(context(), feed, noActivity)?.answeredAt).toBe('2026-09-30T00:00:00Z');
    expect(
      postFact(context(), feed, Post.parse(sitePost('c', { slack_message: null }))),
    ).toBeNull();
  });
  it('emits a fact for each post a page reads, and an activity only for site posts', async () => {
    const fake = await fakeTightknit({ pageSize: 50 });
    try {
      const stream = createTightknitStream({ fetch: fake.fetch });
      let cursor: TightknitCursor | null = null;
      const threads = [];
      const activities = [];
      do {
        const page = await stream.backfill(context(), cursor, [{ id: 'C1' }]);
        threads.push(...(page.threads ?? []));
        activities.push(...page.activities);
        cursor = page.nextCursor;
      } while (cursor);
      expect(threads.map((t) => t.origin).sort()).toEqual(['site', 'slack']);
      expect(activities).toHaveLength(1);
    } finally {
      await fake.close();
    }
  });
});

it('rechecks the current feed binding when its Slack channel changes during a walk', async () => {
  const fake = await fakeTightknit();
  try {
    const stream = createTightknitStream({ fetch: fake.fetch, sleep: async () => {} });
    const channels = [{ id: 'C1' }];
    const listing = await stream.backfill(context(), null, channels);
    Object.assign(fake.feeds[0] ?? {}, { slack_channel_id: 'C2' });
    const page = await stream.backfill(context(), listing.nextCursor, channels);
    expect(page.stats.skippedFeeds).toBe(1);
    expect(page.activities).toEqual([]);
    expect(fake.requests.some((url) => url.pathname.endsWith('/posts'))).toBe(false);
  } finally {
    await fake.close();
  }
});

it('omits the feed label from a discovery checkpoint when Slack no longer selects its channel', async () => {
  const fake = await fakeTightknit();
  try {
    const stream = createTightknitStream({ fetch: fake.fetch, sleep: async () => {} });
    const page = await stream.backfill(context(), null, [{ id: 'C1' }], async () => false);
    expect(page.nextCursor?.feeds).toEqual([]);
    expect(page.nextCursor?.seen).toEqual([]);
    expect(fake.requests.some((url) => url.pathname.endsWith('/posts'))).toBe(false);
  } finally {
    await fake.close();
  }
});
