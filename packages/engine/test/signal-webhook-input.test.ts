import { expect, it } from 'vitest';
import { webhookInput } from '../src/signal-webhooks.js';

const parse = (url: string) =>
  webhookInput.safeParse({ name: 'Hook', url, topics: ['member.tagged'] });

// A refinement runs on text `z.url()` has refused, so it must not parse it unguarded.
it.each(['example.com/hook', 'x', '', 'http://example.com', 'https://a:b@example.com'])(
  'refuses the address %j instead of throwing',
  (url) => {
    expect(parse(url).success).toBe(false);
  },
);

it('accepts an https address', () => {
  expect(parse('https://example.com/hook').success).toBe(true);
});
