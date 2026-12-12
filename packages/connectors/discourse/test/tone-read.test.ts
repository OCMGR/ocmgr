import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { createDiscourseConnector, DiscourseConfig } from '../src/index.js';

it('re-reads only the labelled post and its topic, without a member or topic walk', async () => {
  const body = randomBytes(40).toString('hex');
  const paths: string[] = [];
  const connector = createDiscourseConnector({
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      return path === '/t/9.json'
        ? Response.json({ id: 9, archetype: 'regular' })
        : Response.json({ id: 123, post_type: 1, topic_id: 9, raw: body });
    },
  });
  const result = await connector.readActivityBodies?.(
    {
      connectionId: 'c',
      ingestRunId: 'eval',
      credentials: { apiKey: 'test', apiUsername: 'system' },
      config: DiscourseConfig.parse({ baseUrl: 'https://forum.example', pacing: 0 }),
      now: () => '2026-09-25T00:00:00Z',
    },
    [{ externalId: 'post:123', payload: { post_id: 123 }, occurredAt: '2026-09-25T00:00:00Z' }],
  );
  // The topic is read to make sure it is not a personal message (E-L2).
  expect(paths).toEqual(['/posts/123.json', '/t/9.json']);
  expect(result?.get('post:123') === body).toBe(true);
});

it("skips a like, whose post is somebody else's words, and a post deleted since", async () => {
  const paths: string[] = [];
  const connector = createDiscourseConnector({
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      return path === '/posts/404.json'
        ? Response.json({ errors: ['not found'] }, { status: 404 })
        : Response.json({ id: 7, raw: 'the liked post' });
    },
  });
  const result = await connector.readActivityBodies?.(
    {
      connectionId: 'c',
      ingestRunId: 'eval',
      credentials: { apiKey: 'test', apiUsername: 'system' },
      config: DiscourseConfig.parse({ baseUrl: 'https://forum.example', pacing: 0 }),
      now: () => '2026-09-25T00:00:00Z',
    },
    [
      { externalId: 'like:7:12', payload: { post_id: 7 }, occurredAt: '2026-09-25T00:00:00Z' },
      { externalId: 'post:404', payload: { post_id: 404 }, occurredAt: '2026-09-25T00:00:00Z' },
    ],
  );
  expect(paths).toEqual(['/posts/404.json']);
  expect(result?.size).toBe(0);
});

const toneCtx = () => ({
  connectionId: 'c',
  ingestRunId: 'eval',
  credentials: { apiKey: 'test', apiUsername: 'system' },
  config: DiscourseConfig.parse({ baseUrl: 'https://forum.example', pacing: 0 }),
  now: () => '2026-09-25T00:00:00Z',
});
const ref = (externalId: string, payload: Record<string, unknown> = {}) => ({
  externalId,
  payload,
  occurredAt: '2026-09-25T00:00:00Z',
});

/**
 * The webhook path does not ingest personal messages, but older rows may hold
 * them, and tone evaluation re-reads a labelled `post:`/`topic:` with the admin
 * key, which can read a PM. A private message's text never leaves, whichever
 * way it was ingested.
 */
it('never reads out the text of a personal message, as a reply or as its first post', async () => {
  const paths: string[] = [];
  const connector = createDiscourseConnector({
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path === '/t/50.json') return Response.json({ id: 50, archetype: 'private_message' });
      if (path === '/t/60.json')
        return Response.json({
          id: 60,
          archetype: 'private_message',
          post_stream: { posts: [{ id: 600, post_number: 1, raw: 'pm opening words' }] },
        });
      if (path === '/t/70.json') return Response.json({ id: 70, archetype: 'regular' });
      const id = Number(path.match(/^\/posts\/(\d+)\.json$/)?.[1]);
      return Response.json({
        id,
        post_type: 1,
        topic_id: id < 700 ? 50 : 70,
        raw: `words of post ${id}`,
      });
    },
  });
  const result = await connector.readActivityBodies?.(toneCtx(), [
    ref('post:501', { post_id: 501 }),
    ref('post:502', { post_id: 502 }),
    ref('topic:60'),
    ref('post:701', { post_id: 701 }),
  ]);
  expect([...(result?.keys() ?? [])]).toEqual(['post:701']);
  // One read per topic, however many of its posts are asked about.
  expect(paths.filter((p) => p === '/t/50.json')).toHaveLength(1);
});

it('skips a post whose own topic_archetype says private, or whose topic cannot be read', async () => {
  const paths: string[] = [];
  const connector = createDiscourseConnector({
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path === '/posts/1.json')
        return Response.json({
          id: 1,
          post_type: 1,
          topic_id: 10,
          topic_archetype: 'private_message',
          raw: 'a',
        });
      if (path === '/posts/2.json')
        return Response.json({ id: 2, post_type: 1, topic_id: 20, raw: 'b' });
      if (path === '/posts/3.json') return Response.json({ id: 3, raw: 'c' });
      return Response.json({ errors: ['not found'] }, { status: 404 });
    },
  });
  const result = await connector.readActivityBodies?.(toneCtx(), [
    ref('post:1', { post_id: 1 }),
    ref('post:2', { post_id: 2 }),
    ref('post:3', { post_id: 3 }),
  ]);
  expect(result?.size).toBe(0);
  expect(paths).toEqual(['/posts/1.json', '/posts/2.json', '/t/20.json', '/posts/3.json']);
});

it.each([4, undefined])(
  'requires a regular post type for both tone read paths (%s)',
  async (postType) => {
    const post = {
      id: 11,
      topic_id: 1,
      topic_archetype: 'regular',
      post_number: 1,
      post_type: postType,
      raw: 'staff discussion',
    };
    const connector = createDiscourseConnector({
      fetch: async (url) =>
        Response.json(
          new URL(String(url)).pathname.startsWith('/posts/')
            ? post
            : {
                archetype: 'regular',
                post_stream: { posts: [post] },
              },
        ),
    });
    expect(
      (await connector.readActivityBodies?.(toneCtx(), [ref('post:11'), ref('topic:1')]))?.size,
    ).toBe(0);
  },
);
