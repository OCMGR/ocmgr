import { expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createDiscordConnector, DiscordConfig, DiscordCursor } from '../src/index.js';
import { publicFixture } from './public-fixture.js';

const ctx = {
  connectionId: 'discord',
  ingestRunId: 'run',
  now: () => '2026-01-01T00:00:00Z',
  credentials: { token: 'token' },
  config: DiscordConfig.parse({ guildId: '123', pageSize: 1, messages: false }),
};
const thread = (id: string, owner_id: string) => ({
  id,
  owner_id,
  parent_id: '10',
  name: 'Thread',
  type: 11,
  thread_metadata: { create_timestamp: ctx.now() },
});
it('does not recreate bots as community members via thread activities and advances bot-only pages', async () => {
  const make = () =>
    createDiscordConnector({
      fetch: publicFixture(async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/threads/active'))
          return new Response(JSON.stringify({ threads: [thread('2', '8'), thread('1', '7')] }));
        const id = path.split('/').at(-1);
        return new Response(
          JSON.stringify({ id, username: id === '7' ? 'bot' : 'ada', bot: id === '7' }),
        );
      }, '123'),
    });
  const first = await make().backfill(ctx, DiscordCursor.parse({ stream: 'threads' }));
  assertTransientPrivacy(first);
  expect(first.fragments).toEqual([]);
  expect(first.activities).toEqual([]);
  expect(first.nextCursor).toMatchObject({ threadAfter: '1' });
  const second = await make().backfill(ctx, DiscordCursor.parse(first.nextCursor));
  assertTransientPrivacy(second);
  expect(new Set(second.fragments.map((f) => f.externalId))).toEqual(new Set(['8']));
  expect(second.activities.map((a) => a.identityExternalId)).toEqual(['8']);
  expect(second.nextCursor).toBeNull();
});
it('omits unavailable owners with a warning instead of fabricating an account', async () => {
  const connector = createDiscordConnector({
    fetch: publicFixture(
      async (url) =>
        String(url).endsWith('/threads/active')
          ? new Response(JSON.stringify({ threads: [thread('1', '7')] }))
          : new Response('{}', { status: 404 }),
      '123',
    ),
  });
  const page = await connector.backfill(ctx, DiscordCursor.parse({ stream: 'threads' }));
  assertTransientPrivacy(page);
  expect(page.fragments).toEqual([]);
  expect(page.activities).toEqual([]);
  expect(page.warnings?.[0]).toContain('unavailable');
});
