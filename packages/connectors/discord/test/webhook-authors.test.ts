import { expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createDiscordConnector, DiscordConfig, DiscordCursor } from '../src/index.js';
import { publicFixture } from './public-fixture.js';

it('excludes webhook authors without a bot flag and still advances message pagination', async () => {
  const connector = createDiscordConnector({
    fetch: publicFixture(
      async () =>
        Response.json([
          {
            id: '9',
            webhook_id: '7',
            author: { id: '7', username: 'release-notifications' },
            timestamp: '2026-01-01T00:00:00Z',
            type: 0,
          },
        ]),
      '123',
    ),
  });
  const page = await connector.backfill(
    {
      connectionId: 'discord',
      ingestRunId: 'run',
      now: () => '2026-01-01T00:00:00Z',
      credentials: { token: 'token' },
      config: DiscordConfig.parse({ guildId: '123', pageSize: 1 }),
    },
    DiscordCursor.parse({ stream: 'messages', channels: [{ id: '1', name: 'general' }] }),
  );
  assertTransientPrivacy(page);
  expect(page.fragments).toEqual([]);
  expect(page.activities).toEqual([]);
  expect(page.nextCursor).toMatchObject({ stream: 'messages', before: '9' });
});
