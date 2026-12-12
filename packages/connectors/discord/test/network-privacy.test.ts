import { describe, expect, it } from 'vitest';
import { createDiscordConnector, DiscordConfig, DiscordCursor } from '../src/index.js';

const ctx = {
  connectionId: 'discord',
  ingestRunId: 'run',
  now: () => '2026-10-25T00:00:00Z',
  credentials: { token: 'test' },
  config: DiscordConfig.parse({ guildId: '1' }),
};
const thread = (id: string, type: number, parent = '10') => ({
  id,
  type,
  parent_id: parent,
  owner_id: '7',
  name: 'Thread',
  guild_id: '1',
});
describe('Discord public network collection', () => {
  it('excludes private active threads, restricted parents and DMs before fetching owners or messages', async () => {
    const paths: string[] = [];
    const connector = createDiscordConnector({
      fetch: async (input) => {
        const path = new URL(String(input)).pathname.replace('/api/v10', '');
        paths.push(path);
        if (path === '/guilds/1')
          return Response.json({
            id: '1',
            name: 'Guild',
            roles: [{ id: '1', permissions: '66560' }],
          });
        if (path === '/guilds/1/channels')
          return Response.json([
            { id: '10', name: 'public', type: 0, permission_overwrites: [] },
            {
              id: '20',
              name: 'restricted',
              type: 0,
              permission_overwrites: [{ id: '1', type: 0, allow: '0', deny: '1024' }],
            },
            { id: '30', name: 'dm', type: 1, permission_overwrites: [] },
          ]);
        if (path.endsWith('/threads/active'))
          return Response.json({
            threads: [thread('100', 12), thread('101', 11, '20'), thread('102', 11, '30')],
          });
        if (path.includes('/threads/archived/'))
          return Response.json({ threads: [thread('103', 12)], has_more: false });
        if (path.startsWith('/users/')) return Response.json({ id: '7', username: 'owner' });
        return Response.json([]);
      },
    });
    let cursor: DiscordCursor | null = DiscordCursor.parse({ stream: 'channels' });
    const activities = [];
    for (let count = 0; cursor && count < 20; count++) {
      const page = await connector.backfill(ctx, cursor);
      activities.push(...page.activities);
      cursor = page.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(activities).toEqual([]);
    expect(paths.filter((p) => p.endsWith('/messages'))).toEqual(['/channels/10/messages']);
    expect(paths.some((p) => p.startsWith('/users/') || p.includes('/private'))).toBe(false);
  });
  it.each(['private', 'joined'])('refuses a resumed %s archive checkpoint', async (archiveKind) => {
    const paths: string[] = [];
    const connector = createDiscordConnector({
      fetch: async (input) => {
        const p = new URL(String(input)).pathname;
        paths.push(p);
        if (p.endsWith('/guilds/1'))
          return Response.json({
            id: '1',
            name: 'Guild',
            roles: [{ id: '1', permissions: '66560' }],
          });
        if (p.endsWith('/guilds/1/channels'))
          return Response.json([{ id: '10', type: 0, name: 'public', permission_overwrites: [] }]);
        return Response.json({ threads: [thread('100', 12)], has_more: false });
      },
    });
    const page = await connector.backfill(
      ctx,
      DiscordCursor.parse({
        stream: 'archives',
        archiveKind,
        archiveChannels: [{ id: '10', name: 'public', type: 0 }],
      }),
    );
    expect(page.activities).toEqual([]);
    expect(page.nextCursor).toBeNull();
    expect(paths.some((p) => p.includes('/archived/'))).toBe(false);
  });
});
