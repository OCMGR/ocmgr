import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type ClientOptions, createStackoverflowConnector } from '../src/index.js';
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
// Current parent metadata for paging tests whose scripts exercise the child
// endpoint. Scope-specific tests supply their own parent responses.
function parentListing(path: string) {
  const match = path.match(/\/(questions|answers)\/([\d;]+)$/);
  if (!match?.[2]) return undefined;
  const ids = match[2].split(';').map(Number);
  const items =
    match[1] === 'questions'
      ? ids.map((question_id) => ({
          question_id,
          tags: ['typescript', 'new', 'second'],
          title: `Question ${question_id}`,
        }))
      : ids.map((answer_id) => ({ answer_id, question_id: answer_id - 1 }));
  return { items, has_more: false, quota_remaining: 999 };
}
export function pagingConnector(options: ClientOptions = {}) {
  const fetcher = options.fetch;
  if (!fetcher) return createStackoverflowConnector(options);
  return createStackoverflowConnector({
    ...options,
    fetch: async (input, init) => {
      const parent = parentListing(new URL(String(input)).pathname);
      return parent ? Response.json(parent) : fetcher(input, init);
    },
  });
}
const owner = {
  user_id: 7,
  display_name: 'Ada Lovelace',
  link: 'https://stackoverflow.com/users/7/ada',
  website_url: 'https://github.com/Ada',
  profile_image: 'https://images.example/ada.png',
};
export const fakeConfig = { tags: ['typescript'], pageSize: 1, comments: false };
export const fakeCredentials = { key: 'test-key' };
export function fakeStackoverflow() {
  return fakeServer(({ path, query }) => {
    const wrap = (items: unknown[], has_more = false) => ({
      items,
      has_more,
      quota_remaining: 999,
    });
    const parent = parentListing(path);
    if (parent) return parent;
    if (path.startsWith('/tags/')) return wrap([{ name: 'typescript', count: 2 }]);
    if (path.startsWith('/users/')) return wrap([owner]);
    if (path === '/questions') {
      const page = Number(query.get('page'));
      return wrap(
        page <= 2
          ? [
              {
                question_id: page,
                title: `Question ${page}`,
                owner,
                creation_date: 1700000000 + page,
                link: `https://stackoverflow.com/q/${page}`,
                body: '<p>PRIVATE MESSAGE TEXT</p>',
              },
            ]
          : [],
        page === 1,
      );
    }
    if (/^\/questions\/\d+\/answers$/.test(path)) {
      const id = Number(path.split('/')[2]);
      const page = Number(query.get('page'));
      return wrap(
        page <= 2
          ? [
              {
                answer_id: id * 10 + page,
                question_id: id,
                owner,
                creation_date: 1700000100 + page,
                is_accepted: page === 1,
                body: '<p>PRIVATE MESSAGE TEXT</p>',
              },
            ]
          : [],
        page === 1,
      );
    }
    throw new Error('unknown');
  });
}
