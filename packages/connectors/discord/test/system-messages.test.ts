import { expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createDiscordConnector, DiscordConfig, DiscordCursor } from '../src/index.js';
import { publicFixture } from './public-fixture.js';

it('counts what a person wrote, not the system messages listed under them', async () => {
  const message = (id: string, type: number) => ({
    id,
    author: { id: '42', username: 'ada' },
    timestamp: '2026-01-01T00:00:00Z',
    type,
  });
  const connector = createDiscordConnector({
    // Newest first: a reply, a plain message, a pin notice, a boost and the
    // system channel's "joined the server".
    fetch: publicFixture(
      async (input) =>
        new URL(String(input)).pathname.endsWith('/messages/10')
          ? Response.json({ id: '10', type: 0, channel_id: '1' })
          : Response.json([
              message('15', 19),
              message('14', 0),
              message('13', 6),
              message('12', 8),
              message('11', 7),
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
      config: DiscordConfig.parse({ guildId: '123', pageSize: 10 }),
    },
    DiscordCursor.parse({ stream: 'messages', channels: [{ id: '1', name: 'general' }] }),
  );
  assertTransientPrivacy(page);
  expect(page.activities.map((a) => a.externalId)).toEqual(['message:15', 'message:14']);
  // The joiner is still a member of the server.
  expect(page.fragments.some((f) => f.externalId === '42')).toBe(true);
});

it('preserves reply targets, excluding forwards and references to other guilds', async () => {
  const message = (id: string, reference: object) => ({
    id,
    type: 19,
    author: { id: '42', username: 'ada' },
    timestamp: '2026-01-01T00:00:00Z',
    message_reference: reference,
    referenced_message: { id: '10', author: { id: '43', username: 'bob' } },
  });
  const connector = createDiscordConnector({
    fetch: publicFixture(
      async (input) =>
        new URL(String(input)).pathname.endsWith('/messages/10')
          ? Response.json({ id: '10', type: 0, channel_id: '1' })
          : Response.json([
              message('15', { message_id: '10', channel_id: '1', guild_id: '123' }),
              message('14', { type: 1, message_id: '10', channel_id: '1', guild_id: '123' }),
              message('13', { message_id: '10', channel_id: '1', guild_id: '999' }),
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
      config: DiscordConfig.parse({ guildId: '123' }),
    },
    DiscordCursor.parse({ stream: 'messages', channels: [{ id: '1', name: 'general' }] }),
  );
  expect(page.activities[0]?.payload).toMatchObject({
    reply_to_message_id: '10',
  });
  expect(page.activities[0]?.payload.targetIdentityExternalId).toBeUndefined();
  expect(page.activities[0]?.context?.response?.targetIdentityExternalId).toBe('43');
  for (const row of page.activities.slice(1))
    expect(row.payload.reply_to_message_id).toBeUndefined();
});
