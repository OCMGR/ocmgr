import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import {
  createDiscordConnector,
  DiscordConfig,
  DiscordCursor,
  DiscordPollState,
} from '../src/index.js';
import { publicFixture } from './public-fixture.js';

const ctx = (): ConnectorContext<DiscordConfig> => ({
  connectionId: 'conn',
  ingestRunId: 'run',
  config: DiscordConfig.parse({ guildId: '123', pageSize: 2, enabled: true }),
  credentials: { token: 'token' },
  now: () => '2026-09-13T00:00:00Z',
});
const message = (id: string) => ({
  id,
  author: { id: '7', username: 'ada' },
  timestamp: '2026-09-13T00:00:00Z',
  type: 0,
  content: 'PRIVATE BODY',
});
const response = (rows: unknown) => new Response(JSON.stringify(rows));
const cursor = () =>
  DiscordCursor.parse({ stream: 'messages', channels: [{ id: '456', name: 'general' }] });
describe('Discord durable polling', () => {
  it.each(['2026-02-20T09:10Z', '2026-02-20T09:10:00+0000'])(
    'preserves the join key for %s',
    async (joined_at) => {
      const connector = createDiscordConnector({
        fetch: async () => response([{ user: { id: '7', username: 'Ada' }, joined_at }]),
      });
      const page = await connector.backfill(ctx(), null);
      expect(page.activities).toMatchObject([{ externalId: 'joined:7:2026-02-20T09:10:00.000Z' }]);
    },
  );

  it.each([
    { stream: 'messages', returnTo: undefined, next: 'threads' },
    { stream: 'thread_messages', returnTo: 'threads', next: 'threads' },
    { stream: 'thread_messages', returnTo: 'archives', next: null },
    { stream: 'thread_messages', returnTo: 'done', next: null },
    { stream: 'archives', returnTo: undefined, next: null },
  ])(
    'honours messages=false while resuming $stream/$returnTo',
    async ({ stream, returnTo, next }) => {
      const fetcher = vi.fn<typeof fetch>();
      const connector = createDiscordConnector({ fetch: fetcher });
      const context = ctx();
      context.config.messages = false;
      context.pieceStore = { 'discord:messages': { guildId: '123', channels: { '456': '6' } } };
      const checkpoint = DiscordCursor.parse({
        stream,
        channels: [
          { id: '456', name: 'general' },
          { id: '789', name: 'other' },
        ],
        before: '8',
        messageHighWater: '9',
        archiveChannels: [{ id: '456', name: 'general', type: 0 }],
        ...(returnTo
          ? {
              threadBatch: {
                channels: [
                  { id: '900', name: 'one' },
                  { id: '901', name: 'two' },
                ],
                index: 0,
                returnTo,
              },
            }
          : {}),
      });
      const result = await connector.backfill(context, checkpoint);
      expect(fetcher).not.toHaveBeenCalled();
      expect(result.fragments).toEqual([]);
      expect(result.activities).toEqual([]);
      expect(result.pieceStore).toBeUndefined();
      expect(context.pieceStore['discord:messages']).toEqual({
        guildId: '123',
        channels: { '456': '6' },
      });
      if (next === null) expect(result.nextCursor).toBeNull();
      else
        expect(result.nextCursor).toMatchObject({
          stream: next,
          before: null,
          messageHighWater: null,
        });
      expect(result.nextCursor?.threadBatch).toBeUndefined();
    },
  );
  it('keeps a partially drained channel watermark unchanged across restarts', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response([message('9'), message('8')]))
      .mockResolvedValueOnce(response([message('7'), message('6')]));
    const make = () =>
      createDiscordConnector({ fetch: publicFixture(fetcher, '123'), sleep: async () => {} });
    const context = ctx();
    context.pieceStore = {
      'discord:messages': { guildId: '123', channels: { '456': '6' } },
      unrelated: 'preserve',
    };
    const first = await make().backfill(context, cursor());
    assertTransientPrivacy(first);
    expect(DiscordPollState.parse(first.pieceStore?.['discord:messages']).channels['456']).toBe(
      '6',
    );
    expect(first.nextCursor?.messageHighWater).toBe('9');
    context.config.enabled = false; // Pausing automatic jobs must preserve this in-flight mode.
    const second = await make().backfill(
      { ...context, pieceStore: first.pieceStore ?? {} },
      first.nextCursor,
    );
    assertTransientPrivacy(second);
    expect(second.activities.map((a) => a.externalId)).toEqual(['message:7']);
    expect(DiscordPollState.parse(second.pieceStore?.['discord:messages']).channels['456']).toBe(
      '9',
    );
    expect(second.pieceStore?.unrelated).toBe('preserve');
    expect(second.nextCursor?.stream).toBe('threads');
    assertTransientPrivacy(second);
  });
  it('reads new messages after a complete cycle without re-reading older history', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response([message('11'), message('10')]))
      .mockResolvedValueOnce(response([message('9'), message('8')]));
    const connector = createDiscordConnector({
      fetch: publicFixture(fetcher, '123'),
      sleep: async () => {},
    });
    const context = ctx();
    context.pieceStore = { 'discord:messages': { guildId: '123', channels: { '456': '9' } } };
    const first = await connector.backfill(context, cursor());
    assertTransientPrivacy(first);
    const second = await connector.backfill(
      { ...context, pieceStore: first.pieceStore ?? {} },
      first.nextCursor,
    );
    assertTransientPrivacy(second);
    expect(first.activities.map((a) => a.externalId)).toEqual(['message:11', 'message:10']);
    expect(second.activities).toEqual([]);
    expect(DiscordPollState.parse(second.pieceStore?.['discord:messages']).channels['456']).toBe(
      '11',
    );
    expect(second.nextCursor?.stream).toBe('threads');
  });
  it('does not advance an inaccessible channel checkpoint and resets its in-flight highwater', async () => {
    const connector = createDiscordConnector({
      fetch: publicFixture(async () => new Response('{}', { status: 403 }), '123'),
    });
    const context = ctx();
    context.pieceStore = { 'discord:messages': { guildId: '123', channels: { '456': '9' } } };
    const result = await connector.backfill(context, { ...cursor(), messageHighWater: '20' });
    assertTransientPrivacy(result);
    expect(result.pieceStore).toBeUndefined();
    expect(result.nextCursor?.messageHighWater).toBeNull();
    expect(result.warnings?.join(' ')).toContain('inaccessible');
  });
  it('opts in to polling, keeps manual runs available and refuses a different guild checkpoint', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => response([]));
    const connector = createDiscordConnector({ fetch: fetcher });
    expect(connector.durableState).toBe(true);
    expect(connector.polling).toEqual({
      intervalMinutes: 15,
      defaultEnabled: false,
      walk: 'incremental',
    });
    expect(connector.identityScopeKeys).toEqual(['guildId']);
    const context = ctx();
    context.config.enabled = false;
    expect((await connector.backfill(context, null)).nextCursor?.stream).toBe('channels');
    expect(fetcher).toHaveBeenCalledTimes(1);
    context.config.enabled = true;
    context.pieceStore = { 'discord:messages': { guildId: '999', channels: {} } };
    await expect(connector.backfill(context, null)).rejects.toThrow('server changed');
  });
  it.each([false, undefined])(
    'fully reconciles a fresh manual run when enabled=%s despite previous checkpoints',
    async (enabled) => {
      const context = ctx();
      context.config.enabled = enabled;
      context.pieceStore = { 'discord:messages': { guildId: '123', channels: { '456': '9' } } };
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/members')) return response([]);
        if (path.endsWith('/channels')) return response([{ id: '456', name: 'general', type: 0 }]);
        if (path.endsWith('/messages')) return response([message('8')]);
        return response({ id: '123', name: 'Guild' });
      });
      const connector = createDiscordConnector({
        fetch: publicFixture(fetcher, '123'),
        sleep: async () => {},
      });
      const members = await connector.backfill(context, null);
      assertTransientPrivacy(members);
      expect(members.nextCursor?.incremental).toBe(false);
      // Re-enabling scheduled polling must not change the already-started full walk.
      context.config.enabled = true;
      const channels = await connector.backfill(context, members.nextCursor);
      assertTransientPrivacy(channels);
      const messages = await connector.backfill(context, channels.nextCursor);
      assertTransientPrivacy(messages);
      expect(messages.activities.map((activity) => activity.externalId)).toEqual(['message:8']);
      expect(
        DiscordPollState.parse(messages.pieceStore?.['discord:messages']).channels['456'],
      ).toBe('9');
    },
  );
});
