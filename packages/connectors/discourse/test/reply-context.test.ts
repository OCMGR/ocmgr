import { expect, it } from 'vitest';
import { parsePost, profileFragments } from '../src/parse.js';

it('retains topic-local selected parent numbers and leaves root responses distinct', () => {
  const ctx = { connectionId: 'c', ingestRunId: 'r', now: () => '2026-10-25T00:00:00Z' };
  const options = { baseUrl: 'https://forum.example.com', storeText: false };
  const post = {
    created_at: ctx.now(),
    id: 3,
    user_id: 2,
    post_number: 3,
    topic_id: 9,
    reply_to_post_number: 2,
  };
  expect(parsePost(ctx, post, options).activities[0]?.payload).toMatchObject({
    topic_id: 9,
    post_number: 3,
    reply_to_post_number: 2,
  });
  expect(
    parsePost(ctx, { ...post, reply_to_post_number: null }, options).activities[0]?.payload
      .reply_to_post_number,
  ).toBeUndefined();
});

it('keeps the category fallback and treats emphasized links as mentions in posts', () => {
  const ctx = { connectionId: 'c', ingestRunId: 'r', now: () => '2026-10-25T00:00:00Z' };
  const opts = { baseUrl: 'https://forum.example.com', storeText: false };
  const post = {
    created_at: ctx.now(),
    id: 3,
    user_id: 2,
    post_number: 3,
    topic_id: 9,
    category_id: 17,
    category_slug: ' ',
    raw: '**https://github.com/ada**',
  };
  const result = parsePost(ctx, post, opts);
  expect(result.activities[0]?.payload.category).toBe('17');
  expect(result.fragments).toMatchObject([{ field: 'xref_mention', value: 'github:ada' }]);
  expect(
    parsePost(ctx, { ...post, category_slug: 'news' }, opts).activities[0]?.payload.category,
  ).toBe('news');
  expect(
    parsePost(ctx, post, { ...opts, categoryNames: new Map([[17, 'notices']]) }).activities[0]
      ?.payload.category,
  ).toBe('notices');
});

it('prefers the full bio and falls back to the same profile’s excerpt for blank text', () => {
  const ctx = { connectionId: 'c', ingestRunId: 'r', now: () => '2026-10-25T00:00:00Z' };
  const fragments = (bio_raw: string, bio_excerpt: string) =>
    profileFragments(
      ctx,
      { id: 1, username: 'test', bio_raw, bio_excerpt },
      { baseUrl: 'https://forum.example.com' },
    );
  expect(fragments('  ', 'Writer')).toMatchObject([{ field: 'bio', value: 'Writer' }]);
  expect(fragments('  ', '')).toEqual([]);
  expect(fragments('_github.com/ada_', 'Excerpt')).toMatchObject([
    { field: 'bio', value: '_github.com/ada_' },
    { field: 'xref', value: 'github:ada' },
  ]);
});
