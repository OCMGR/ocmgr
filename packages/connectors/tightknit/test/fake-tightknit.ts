import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
export const sitePost = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  message_id: `message-${id}`,
  source: 'site',
  title: `Title ${id}`,
  content_created_at: '2026-09-21T12:00:00Z',
  body_plaintext: 'PRIVATE SITE WORDS',
  comments_count: 1,
  reactions_count: 2,
  selected_answer_message_ids: [],
  author: {
    profile_id: 'profile-1',
    slack_user_id: 'U1',
    email: 'private@tightknit.test',
    preferred_name: 'Private name',
  },
  slack_message: { message_ts: 1790000000.000005, permalink: null, parent_slack_message_id: null },
  ...extra,
});
export async function fakeTightknit(options: { pageSize?: number } = {}) {
  const posts = [
    sitePost('slack', { source: 'slack', slack_message: { message_ts: 1790000000.000001 } }),
    sitePost('site'),
  ];
  const feeds: Record<string, unknown>[] = [
    {
      id: 'feed-1',
      slack_channel_id: 'C1',
      slack_channel_name: 'general',
      slack_channel_is_private: false,
      label: 'General',
      is_archived: false,
      is_unlisted: false,
    },
    {
      id: 'archived',
      slack_channel_id: 'C2',
      slack_channel_name: 'old',
      slack_channel_is_private: false,
      label: 'Old',
      is_archived: true,
      is_unlisted: false,
    },
  ];
  const postsByFeed = new Map<string, unknown[]>([['feed-1', posts]]);
  const requests: URL[] = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'https://api.tightknit.ai');
    requests.push(u);
    let data: unknown;
    const page = (rows: unknown[]) => {
      const n = Number(u.searchParams.get('page') ?? 0);
      const size = options.pageSize ?? 1;
      return {
        page: n,
        per_page: size,
        count: rows.slice(n * size, n * size + size).length,
        total_records: rows.length,
        total_pages: Math.ceil(rows.length / size),
        has_next: (n + 1) * size < rows.length,
        records: rows.slice(n * size, n * size + size),
      };
    };
    const feedPosts = /^\/admin\/v0\/feeds\/([^/]+)\/posts$/.exec(u.pathname)?.[1];
    if (u.pathname === '/admin/v0/api_key/me')
      data = { type: 'standard', tenant: 'community', permissions: ['feeds:read', 'posts:read'] };
    else if (u.pathname === '/admin/v0/feeds') data = page(feeds);
    else if (feedPosts && postsByFeed.has(feedPosts)) data = page(postsByFeed.get(feedPosts) ?? []);
    else {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: true, data }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fetcher: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    if (u.origin !== 'https://api.tightknit.ai') throw new Error('Unexpected origin');
    return fetch(origin + u.pathname + u.search, init);
  };
  return {
    posts,
    feeds,
    postsByFeed,
    requests,
    fetch: fetcher,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    },
  };
}
