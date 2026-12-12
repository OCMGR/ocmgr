import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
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
  credentials: { token: 'fixture' },
  now: () => '2026-10-25T00:00:00Z',
  config: DiscordConfig.parse({ guildId: '1', pageSize: 1, enabled: true }),
});
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const thread = (id: string, parent = '10', owner = '7') => ({
  id,
  parent_id: parent,
  guild_id: '1',
  type: 11,
  name: `thread-${id}`,
  owner_id: owner,
  thread_metadata: {
    create_timestamp: '2026-10-01T00:00:00Z',
    archive_timestamp: id === '100' ? '2026-10-20T00:00:00Z' : '2026-10-19T00:00:00Z',
  },
});
const message = (id: string, target?: string) => ({
  id,
  author: { id: '9', username: 'reply-author' },
  type: target ? 19 : 0,
  timestamp: '2026-10-10T00:00:00Z',
  ...(target
    ? {
        message_reference: {
          type: 0,
          message_id: target,
          channel_id: id.slice(0, -1),
          guild_id: '1',
        },
      }
    : {}),
});

describe('Discord thread message walks', () => {
  it('resumes public archive pages and never requests private archives', async () => {
    const requests: URL[] = [];
    const fetcher: typeof fetch = async (input) => {
      const u = new URL(String(input));
      requests.push(u);
      const p = u.pathname.replace('/api/v10', '');
      if (p.startsWith('/users/'))
        return json({ id: p.split('/').at(-1), username: 'owner', bot: p.endsWith('/8') });
      if (p === '/channels/10/threads/archived/public')
        return json({
          threads: [thread(u.searchParams.has('before') ? '99' : '100', '10', '8')],
          has_more: !u.searchParams.has('before'),
        });
      if (p === '/channels/10/threads/archived/private') return json({}, 403);
      if (p === '/channels/10/users/@me/threads/archived/private')
        return json({
          threads: [thread(u.searchParams.has('before') ? '97' : '98')],
          has_more: !u.searchParams.has('before'),
        });
      if (p === '/channels/20/threads/archived/public')
        return json({ threads: [thread('96', '20')], has_more: false });
      if (p.endsWith('/messages')) {
        const id = p.split('/')[2] as string;
        const before = u.searchParams.get('before');
        return json(
          !before ? [message(`${id}1`, `${id}0`)] : before.endsWith('1') ? [message(`${id}0`)] : [],
        );
      }
      throw new Error(p);
    };
    const context = ctx();
    let cursor: DiscordCursor | null = DiscordCursor.parse({
      stream: 'archives',
      archiveChannels: [
        { id: '10', name: 'text', type: 0 },
        { id: '20', name: 'forum', type: 15 },
      ],
    });
    const messages = [],
      warnings = [];
    let pages = 0;
    while (cursor) {
      const page = await createDiscordConnector({ fetch: publicFixture(fetcher) }).backfill(
        context,
        cursor,
      );
      assertTransientPrivacy(page);
      messages.push(...page.activities.filter((a) => a.type === 'message'));
      warnings.push(...(page.warnings ?? []));
      if (page.pieceStore) context.pieceStore = page.pieceStore;
      cursor = page.nextCursor
        ? DiscordCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)))
        : null;
      expect(++pages).toBeLessThan(40);
    }
    expect(messages).toHaveLength(6);
    for (const message of messages)
      expect(message.payload.thread_ref).toBe(`discord:thread:${message.payload.channel_id}`);
    expect(
      messages
        .filter((m) => m.payload.reply_to_message_id)
        .map((m) => m.payload.reply_to_message_id),
    ).toEqual(['1000', '990', '960']);
    expect(messages.every((m) => m.identityExternalId === '9')).toBe(true);
    expect(warnings).toHaveLength(0);
    expect(requests.some((u) => u.pathname.includes('/private'))).toBe(false);
    expect(
      requests
        .filter((u) => u.pathname.endsWith('/threads/archived/public'))
        .map((u) => u.searchParams.get('before')),
    ).toEqual([null, '2026-10-20T00:00:00Z', null]);
    expect(
      requests
        .filter((u) => u.pathname.includes('/users/@me/threads/'))
        .map((u) => u.searchParams.get('before')),
    ).toEqual([]);
    expect(DiscordPollState.parse(context.pieceStore?.['discord:messages']).channels).toMatchObject(
      { '100': '1001', '96': '961' },
    );
  });
  it('keeps an active thread batch across pagination and reads only new messages when revisited', async () => {
    const context = ctx();
    context.pieceStore = { 'discord:messages': { guildId: '1', channels: { '100': '1000' } } };
    const connector = createDiscordConnector({
      fetch: publicFixture(async (input) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith('/threads/active')) return json({ threads: [thread('100')] });
        if (u.pathname.includes('/users/')) return json({ id: '7', username: 'owner' });
        return json(u.searchParams.has('before') ? [message('1000')] : [message('1001', '1000')]);
      }),
    });
    const roots = await connector.backfill(context, DiscordCursor.parse({ stream: 'threads' }));
    expect(roots.nextCursor?.stream).toBe('thread_messages');
    expect(roots.activities[0]?.payload.thread_ref).toBe('discord:thread:100');
    const first = await connector.backfill(context, roots.nextCursor);
    expect(DiscordPollState.parse(first.pieceStore?.['discord:messages']).channels['100']).toBe(
      '1000',
    );
    const last = await connector.backfill(
      { ...context, pieceStore: first.pieceStore ?? {} },
      first.nextCursor,
    );
    expect(first.activities.map((a) => a.externalId)).toEqual(['message:1001']);
    expect(last.activities).toEqual([]);
    expect(last.nextCursor).toBeNull();
    expect(DiscordPollState.parse(last.pieceStore?.['discord:messages']).channels['100']).toBe(
      '1001',
    );
  });
  it('refuses stalled archive pagination and threads from another parent', async () => {
    const start = DiscordCursor.parse({
      stream: 'archives',
      archiveBefore: '2026-10-20T00:00:00Z',
      archiveChannels: [{ id: '10', name: 'text', type: 0 }],
    });
    const stalled = createDiscordConnector({
      fetch: publicFixture(async () => json({ threads: [thread('100')], has_more: true })),
    });
    await expect(stalled.backfill(ctx(), start)).rejects.toThrow('did not advance');
    const foreign = createDiscordConnector({
      fetch: publicFixture(async () => json({ threads: [thread('100', '20')], has_more: false })),
    });
    await expect(foreign.backfill(ctx(), start)).rejects.toThrow('another parent');
  });
});
