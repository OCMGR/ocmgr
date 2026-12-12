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
const user = {
  id: 7,
  username: 'ada',
  name: 'Ada Lovelace',
  github_username: 'Ada',
  twitter_username: 'ada',
  website_url: 'https://ada.example',
  profile_image: 'https://images.example/ada.png',
};
export const fakeConfig = { organization: 'ocmgr', pageSize: 1 };
export const fakeCredentials = { apiKey: 'test-key' };
export function publishedArticle(id = 1, username = 'org') {
  return {
    id,
    organization: { username },
    title: `Article ${id}`,
    url: `https://dev.to/${username}/article-${id}`,
  };
}
export function fakeDev() {
  return fakeServer(({ path, query }) => {
    if (path === '/users/me' || path === '/users/by_username') return user;
    if (path === '/organizations/ocmgr') return { id: 1, username: 'ocmgr', name: 'OCMGR' };
    if (path === '/organizations/ocmgr/users') return Number(query.get('page')) === 1 ? [user] : [];
    if (path === '/organizations/ocmgr/articles')
      return Number(query.get('page')) <= 2
        ? [
            {
              id: Number(query.get('page')),
              title: `Article ${query.get('page')}`,
              url: `https://dev.to/ada/article-${query.get('page')}`,
              published_at: '2025-01-01T12:00:00Z',
              user: { username: 'ada', name: 'Ada Lovelace' },
              body_markdown: null,
              body_html: '<p>PRIVATE MESSAGE TEXT</p>',
            },
          ]
        : [];
    if (/^\/articles\/\d+$/.test(path))
      return publishedArticle(Number(path.split('/').at(-1)), 'ocmgr');
    if (path === '/comments')
      return [
        {
          id_code: `${query.get('a_id')}a`,
          created_at: '2025-01-02T12:00:00Z',
          user: { username: 'ada' },
          body_html: '<p>PRIVATE MESSAGE TEXT</p>',
          children: [
            {
              id_code: `${query.get('a_id')}b`,
              created_at: '2025-01-03T12:00:00Z',
              user: { username: 'ada' },
              body_markdown: null,
              body_html: '<p>PRIVATE MESSAGE TEXT</p>',
            },
          ],
        },
      ];
    throw new Error('unknown');
  });
}
