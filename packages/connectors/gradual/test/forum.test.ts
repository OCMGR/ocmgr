import { describe, expect, it } from 'vitest';
import { GradualClient } from '../src/client.js';
import { forumActor } from '../src/forum.js';
import { createGradualConnector, GradualConfig, GradualCursor } from '../src/index.js';

const at = '2026-10-25T10:00:00.000Z';
const ctx = () => ({
  connectionId: 'c1',
  ingestRunId: 'r1',
  config: GradualConfig.parse({ baseUrl: 'https://community.example.com', pageSize: 1 }),
  credentials: { clientId: 'id', clientSecret: 'secret' },
  now: () => at,
});
const response = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const root = {
  id: 'p1',
  createdAt: at,
  status: 'published',
  content: 'private root',
  poster: { email: 'ada+forum@example.com' },
};
const reply = {
  id: 'c1',
  postId: 'p1',
  createdAt: at,
  status: 'published',
  content: 'private reply',
  commenter: { email: 'grace@example.com' },
};

describe('Gradual forum root responses', () => {
  it('resumes published post/comment pages and resolves source user IDs, including plus-addresses', async () => {
    const asked: URL[] = [];
    const options = {
      sleep: async () => {},
      fetch: async (input: Parameters<typeof fetch>[0]) => {
        const url = new URL(String(input));
        asked.push(url);
        if (url.pathname.endsWith('/users')) {
          const email = url.searchParams.get('email');
          return response({
            userId: email?.startsWith('ada+') ? 'u1' : 'u2',
            userEmail: email,
            displayName: email?.startsWith('ada+') ? 'Ada' : 'Grace',
          });
        }
        const results =
          url.searchParams.get('pageNum') === '1'
            ? [url.pathname.endsWith('/posts') ? root : reply]
            : [];
        return response({
          results,
          pageNumber: Number(url.searchParams.get('pageNum')),
          size: results.length,
        });
      },
    };
    let cursor: GradualCursor | null = { forum: 'posts', pageNum: 1 };
    const pages = [];
    let context = ctx();
    for (let i = 0; i < 8 && cursor; i++) {
      const connector = createGradualConnector(options);
      const page = await connector.backfill(context, cursor);
      pages.push(page);
      cursor = page.nextCursor
        ? GradualCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)))
        : null;
      context = { ...context, ...{ pieceStore: page.pieceStore } };
    }
    expect(cursor).toBeNull();
    const activities = pages.flatMap((p) => p.activities);
    expect(activities.map((a) => a.identityExternalId)).toEqual([
      'community.example.com:u1',
      'community.example.com:u2',
    ]);
    expect(activities[1]?.context).toEqual({
      version: 1,
      contentKey: 'comment:c1',
      response: { kind: 'root_response', targetContentKey: 'post:p1' },
    });
    expect(activities.map((a) => a.body)).toEqual(['private root', 'private reply']);
    expect(JSON.stringify(activities.map(({ body: _body, ...rest }) => rest))).not.toContain(
      'private',
    );
    expect(asked.some((url) => url.search.includes('%2B'))).toBe(true);
    expect(pages.flatMap((p) => p.fragments).every((f) => !f.verified)).toBe(true);
  });

  it('does not invent accounts for missing, deleted or mismatched source users', async () => {
    const c = ctx();
    expect(
      await forumActor(
        new GradualClient(c, { fetch: async () => response({}, 404) }),
        'gone@example.com',
      ),
    ).toBeNull();
    expect(await forumActor(new GradualClient(c), undefined)).toBeNull();
    await expect(
      forumActor(
        new GradualClient(c, {
          fetch: async () => response({ userId: 'u2', userEmail: 'other@example.com' }),
        }),
        'ada@example.com',
      ),
    ).rejects.toThrow('different account');
  });

  it('counts unresolvable authors and skips moderation records without fetching their profiles', async () => {
    const asked: string[] = [];
    const connector = createGradualConnector({
      sleep: async () => {},
      fetch: async (input) => {
        const url = new URL(String(input));
        asked.push(url.pathname);
        return response({
          pageNumber: 1,
          size: 3,
          results: [
            { ...reply, status: 'initialCheck' },
            { ...reply, commenter: {} },
            { ...reply, postId: null },
          ],
        });
      },
    });
    const c = ctx();
    c.config.pageSize = 100;
    const page = await connector.backfill(c, { forum: 'comments', pageNum: 1 });
    expect(page.activities).toEqual([]);
    expect(page.stats).toMatchObject({ unavailableAuthors: 1, skipped: 2 });
    expect(asked).toHaveLength(1);
  });
});
