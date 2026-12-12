import { expect, it } from 'vitest';
import { parsePost } from '../src/parse.js';

it('retains topic-local selected parent numbers and leaves root responses distinct', () => {
  const ctx = { connectionId: 'c', ingestRunId: 'r', now: () => '2026-10-25T00:00:00Z' };
  const options = { baseUrl: 'https://forum.example.com', storeText: false };
  const post = { id: 3, user_id: 2, post_number: 3, topic_id: 9, reply_to_post_number: 2 };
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
