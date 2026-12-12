import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
export interface FakeRequest {
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | string[] | undefined>;
  body: { query?: string; variables?: Record<string, unknown> };
}
export async function fakeServer(handler: (request: FakeRequest) => unknown) {
  const requests: FakeRequest[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const url = new URL(req.url ?? '/', 'http://localhost');
    const request = {
      path: url.pathname,
      query: url.searchParams,
      headers: req.headers,
      body: body ? (JSON.parse(body) as FakeRequest['body']) : {},
    };
    requests.push(request);
    if (
      String(
        req.headers.authorization ?? req.headers['api-key'] ?? url.searchParams.get('key'),
      ).includes('bad')
    ) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid credential' }));
      return;
    }
    try {
      const result = handler(request);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unknown fake endpoint' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
const user = { id: '7', username: 'ada', global_name: 'Ada Lovelace', avatar: 'photo' };
export const fakeConfig = { guildId: '123', pageSize: 1 };
export const fakeCredentials = { token: 'test-token' };
export function fakeDiscord() {
  return fakeServer(({ path, query }) => {
    if (path === '/users/7') return user;
    if (path === '/users/@me') return { id: '99', username: 'bot', bot: true };
    if (path === '/guilds/123')
      return { id: '123', name: 'OCMGR', roles: [{ id: '123', permissions: '66560' }] };
    if (path === '/guilds/123/members')
      return query.has('after') ? [] : [{ user, joined_at: '2025-01-01T12:00:00Z' }];
    if (path === '/guilds/123/channels')
      return [{ id: '456', name: 'general', type: 0, permission_overwrites: [] }];
    if (path === '/guilds/123/threads/active')
      return {
        threads: [
          {
            id: '1000000000000000001',
            name: 'A thread title',
            type: 11,
            parent_id: '456',
            owner_id: '7',
            thread_metadata: { create_timestamp: '2025-01-01T12:00:00Z' },
          },
        ],
      };
    if (path === '/channels/1000000000000000001')
      return { id: '1000000000000000001', type: 11, parent_id: '456' };
    if (path === '/channels/1000000000000000001/messages') return [];
    if (path.includes('/threads/archived/')) return { threads: [], has_more: false };
    if (path === '/channels/456/messages') {
      const before = query.get('before');
      return before === '1'
        ? []
        : [
            {
              id: before ? '1' : '2',
              author: user,
              timestamp: '2025-01-02T12:00:00Z',
              type: 0,
              content: 'PRIVATE MESSAGE TEXT',
              reactions: [{ count: 2, emoji: { id: null, name: 'thumbsup' } }],
            },
          ];
    }
    throw new Error('unknown');
  });
}
