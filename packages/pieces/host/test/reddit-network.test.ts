import { describe, expect, it } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import {
  createPieceConnector,
  mapPieceResult,
  type PieceCursor,
  runRecipe,
} from '../src/connector.js';
import { redditTreePage } from '../src/reddit.js';
import { context, fakeRuntime, stored } from './breadth-fakes.js';

const post = {
  kind: 't3',
  data: { name: 't3_p1', subreddit: 'community', author: 'ada', created_utc: 1789128000 },
};
const comment = (id: string, parent: string, author = 'grace') => ({
  kind: 't1',
  data: {
    name: `t1_${id}`,
    parent_id: parent,
    link_id: 't3_p1',
    subreddit: 'community',
    author,
    created_utc: 1789128000,
    body: 'private words',
    replies: '' as unknown,
  },
});
const listing = (children: unknown[]) => ({ data: { children } });

describe('Reddit reply collection', () => {
  it('preserves fractional Unix seconds on posts and replies without changing IDs', () => {
    const map = pieceMapping('reddit');
    const ctx = context({ enabled: true, subreddit: 'community' });
    for (const [stream, row] of [
      ['posts', post],
      ['comments', comment('c1', 't3_p1')],
    ] as const) {
      const activity = (created_utc: number | string) =>
        mapPieceResult(map, stream, [{ ...row, data: { ...row.data, created_utc } }], ctx)
          .activities[0];
      const whole = activity(1789134398);
      expect(whole?.occurredAt).toBe('2026-09-11T13:46:38.000Z');
      expect(activity(1789134398.790606)).toMatchObject({
        externalId: whole?.externalId,
        occurredAt: '2026-09-11T13:46:38.790606Z',
      });
      expect(activity('1789134398.0000001234')?.occurredAt).toBe('2026-09-11T13:46:38.0000001234Z');
    }
  });
  it('resumes nested trees and morechildren beyond 100 IDs without storing text', async () => {
    const parent = comment('c1', 't3_p1', '[deleted]');
    parent.data.replies = listing([comment('c2', 't1_c1')]);
    const ids = Array.from({ length: 101 }, (_, i) => `x${i}`);
    const runtime = fakeRuntime((url, query) => {
      if (url === '/r/community/new')
        return { status: 200, body: { data: { children: [post], after: null } } };
      if (url === '/comments/p1')
        return {
          status: 200,
          body: [listing([post]), listing([parent, { kind: 'more', data: { children: ids } }])],
        };
      if (url === '/api/morechildren') {
        expect(query.link_id).toBe('t3_p1');
        const requested = String(query.children).split(',');
        expect(requested.length).toBeLessThanOrEqual(100);
        return {
          status: 200,
          body: {
            json: { errors: [], data: { things: requested.map((id) => comment(id, 't1_c2')) } },
          },
        };
      }
      return undefined;
    });
    let cursor: ReturnType<typeof PieceCursor.parse> | null = null;
    const pages = [];
    for (let i = 0; i < 8; i++) {
      const c = createPieceConnector(pieceMapping('reddit'), runtime);
      const page = await c.backfill(
        context(c.configSchema.parse({ subreddit: 'community' })),
        cursor,
      );
      pages.push(page);
      cursor = JSON.parse(JSON.stringify(page.nextCursor));
      expect(JSON.stringify(cursor)).not.toMatch(/private words|grace|ada/);
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    const activities = pages.flatMap((p) => p.activities);
    expect(activities).toHaveLength(103);
    expect(activities.find((a) => a.externalId === 't1_c2')?.context?.response).toEqual({
      kind: 'reply',
      targetContentKey: 't1_c1',
    });
    expect(pages.map(stored).join('')).not.toContain('private words');
    expect(runtime.asked.filter((r) => r.url === '/api/morechildren')).toHaveLength(2);
  });

  it('polls new comments independently of submission age and preserves source parent IDs', async () => {
    const mapping = pieceMapping('reddit');
    const recipe = mapping.piece.triggers.find((t) => t.name === 'new-comments')?.recipe;
    if (!recipe) throw new Error('Missing comments recipe');
    const runtime = fakeRuntime((url, query) => {
      expect(url).toBe('/r/community/comments');
      return {
        status: 200,
        body: {
          data: {
            children: query.after ? [] : [comment('new1', 't3_old1')],
            after: query.after ? null : 't1_new1',
          },
        },
      };
    });
    const ctx = context({ enabled: true, subreddit: 'community' });
    const first = await runRecipe(mapping, recipe, ctx, null, runtime);
    expect(first.page.activities[0]?.context?.response?.targetContentKey).toBe('t3_old1');
    const second = await runRecipe(mapping, recipe, ctx, first.cursor, runtime);
    expect(second.cursor).toBeNull();
    expect(runtime.asked[1]?.query.after).toBe('t1_new1');
  });

  it('counts omitted deleted comments and refuses foreign trees and malformed cursors', async () => {
    const cursor = {
      after: null,
      done: true,
      posts: ['p1'],
      tree: { post: 'p1', more: ['gone'], continuations: [], seen: [], continued: [] },
    };
    const page = await redditTreePage(
      async () => ({ json: { errors: [], data: { things: [] } } }),
      'community',
      cursor,
    );
    expect(page.unavailable).toBe(1);
    expect(page.cursor).toBeNull();
    await expect(
      redditTreePage(
        async () => [
          listing([]),
          listing([
            {
              ...comment('c1', 't3_p1'),
              data: { ...comment('c1', 't3_p1').data, subreddit: 'other' },
            },
          ]),
        ],
        'community',
        { after: null, done: true, posts: ['p1'] },
      ),
    ).rejects.toThrow('another');
    await expect(
      redditTreePage(async () => null, 'community', { ...cursor, posts: ['../escape'] }),
    ).rejects.toThrow();
  });
});
