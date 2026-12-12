import { expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createDiscordConnector, DiscordConfig, DiscordCursor } from '../src/index.js';
import { publicFixture } from './public-fixture.js';

const ctx = {
  connectionId: 'discord',
  ingestRunId: 'run',
  now: () => '2026-01-01T00:00:00Z',
  credentials: { token: 'token' },
  config: DiscordConfig.parse({ guildId: '123', pageSize: 1 }),
};
it('skips an inaccessible channel with an explicit warning and resumes the next', async () => {
  const connector = createDiscordConnector({
    fetch: publicFixture(async () => new Response('denied', { status: 403 }), '123'),
  });
  const page = await connector.backfill(
    ctx,
    DiscordCursor.parse({
      stream: 'messages',
      channels: [
        { id: '1', name: 'private' },
        { id: '2', name: 'public' },
      ],
      before: '9',
    }),
  );
  assertTransientPrivacy(page);
  expect(page.warnings?.[0]).toContain('inaccessible');
  expect(page.nextCursor).toMatchObject({ channelIndex: 1, before: null });
});
it('bot-only pages still advance and repeated member cursors fail explicitly', async () => {
  const connector = createDiscordConnector({
    fetch: async () => new Response('[{"user":{"id":"7","username":"bot","bot":true}}]'),
  });
  const page = await connector.backfill(ctx, null);
  assertTransientPrivacy(page);
  expect(page.fragments).toEqual([]);
  expect(page.nextCursor).toMatchObject({ after: '7' });
  await expect(connector.backfill(ctx, DiscordCursor.parse(page.nextCursor))).rejects.toThrow(
    'did not advance',
  );
});
it.each([403, 404])('resumes the batch when a saved thread lookup returns %s', async (status) => {
  const messages = vi.fn<typeof fetch>();
  const guild = publicFixture(messages, '123');
  const connector = createDiscordConnector({
    fetch: (input, init) =>
      new URL(String(input)).pathname.endsWith('/channels/111')
        ? Promise.resolve(new Response(null, { status }))
        : guild(input, init),
  });
  const page = await connector.backfill(
    ctx,
    DiscordCursor.parse({
      stream: 'thread_messages',
      before: '100',
      messageHighWater: '101',
      threadBatch: {
        channels: [
          { id: '111', name: 'no longer available' },
          { id: '222', name: 'still available' },
        ],
        index: 0,
        returnTo: 'done',
      },
    }),
  );
  expect(messages).not.toHaveBeenCalled();
  expect(page.pieceStore).toBeUndefined();
  expect(page.warnings?.[0]).toContain('inaccessible');
  expect(page.nextCursor).toMatchObject({
    before: null,
    messageHighWater: null,
    threadBatch: { index: 1 },
  });
});
it('message activity can be disabled without requesting a message endpoint', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(
      async (url) =>
        new Response(
          JSON.stringify(
            String(url).endsWith('/channels')
              ? [{ id: '1', name: 'general', type: 0 }]
              : { id: '123', name: 'Guild' },
          ),
        ),
    );
  const page = await createDiscordConnector({ fetch: fetcher }).backfill(
    { ...ctx, config: { ...ctx.config, messages: false } },
    DiscordCursor.parse({ stream: 'channels' }),
  );
  assertTransientPrivacy(page);
  expect(page.nextCursor).toMatchObject({ stream: 'threads' });
  expect(fetcher.mock.calls.every(([url]) => !String(url).includes('/messages'))).toBe(true);
});
