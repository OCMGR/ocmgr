import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createDiscordConnector, DiscordConfig, DiscordCursor } from '../src/index.js';

it('reads text/announcement channels and forum/media thread messages without treating the parent as a message channel', async () => {
  const paths: string[] = [];
  const ctx = {
    connectionId: 'discord',
    ingestRunId: 'run',
    now: () => '2026-01-01T00:00:00Z',
    credentials: { token: 'key' },
    config: DiscordConfig.parse({ guildId: '1' }),
  };
  const connector = createDiscordConnector({
    fetch: async (input) => {
      const path = new URL(String(input)).pathname.replace('/api/v10', '');
      paths.push(path);
      let body: unknown;
      if (path === '/guilds/1')
        body = { id: '1', name: 'Guild', roles: [{ id: '1', permissions: '66560' }] };
      else if (path === '/guilds/1/channels')
        body = [0, 5, 15, 16].map((type) => ({
          id: String(type),
          name: `type-${type}`,
          type,
          permission_overwrites: [],
        }));
      else if (path === '/guilds/1/threads/active')
        body = {
          threads: [15, 16].map((parent) => ({
            id: String(parent * 10),
            parent_id: String(parent),
            type: 11,
            name: `Thread-${parent}`,
            owner_id: '7',
            thread_metadata: { create_timestamp: ctx.now() },
          })),
        };
      else if (/^\/channels\/\d+$/.test(path))
        body = {
          id: path.split('/')[2],
          type: 11,
          parent_id: String(Number(path.split('/')[2]) / 10),
        };
      else if (path === '/users/7') body = { id: '7', username: 'ada' };
      else if (
        [
          '/channels/0/messages',
          '/channels/5/messages',
          '/channels/150/messages',
          '/channels/160/messages',
        ].includes(path)
      )
        body = [];
      else if (path.includes('/threads/archived/')) body = { threads: [], has_more: false };
      else throw new Error(`Unexpected request ${path}`);
      return new Response(JSON.stringify(body));
    },
  });
  let cursor: DiscordCursor | null = DiscordCursor.parse({ stream: 'channels' });
  const types: string[] = [];
  let pages = 0;
  do {
    const page = await connector.backfill(ctx, cursor);
    assertTransientPrivacy(page);
    types.push(...page.activities.map((a) => a.type));
    cursor = page.nextCursor ? DiscordCursor.parse(page.nextCursor) : null;
    expect(++pages).toBeLessThan(20);
  } while (cursor);
  expect(types).toEqual(['thread_created', 'thread_created']);
  expect(paths.filter((path) => path.endsWith('/messages'))).toEqual([
    '/channels/0/messages',
    '/channels/5/messages',
    '/channels/150/messages',
    '/channels/160/messages',
  ]);
});
it('documents thread message coverage and permission limits', () => {
  for (const path of ['../README.md', '../../../../packages/mcp/resources/connectors.md']) {
    const doc = readFileSync(new URL(path, import.meta.url), 'utf8');
    expect(doc).toContain('Forum (type 15) and media (type 16)');
    expect(doc).toContain('active and archived thread messages');
    expect(doc).toContain('thread_created');
  }
  expect(
    readFileSync(
      new URL('../../../../packages/mcp/resources/connectors.md', import.meta.url),
      'utf8',
    ),
  ).toContain('active/archived thread messages');
});
