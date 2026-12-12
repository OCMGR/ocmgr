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
const member = { id: '7', name: 'Ada Lovelace' };
export const fakeConfig = { urlname: 'ocmgr', pageSize: 1 };
export const fakeCredentials = { accessToken: 'test-token' };
export function fakeMeetup() {
  return fakeServer(({ body }) => {
    const query = body.query ?? '';
    const after = body.variables?.after;
    const page = (nodes: unknown[], next: boolean) => ({
      edges: nodes.map((node) => ({ node })),
      pageInfo: { hasNextPage: next, endCursor: next ? 'second' : null },
    });
    if (query.includes('self {')) return { data: { self: member } };
    if (query.includes('memberships('))
      return { data: { groupByUrlname: { memberships: page([member], !after) } } };
    if (query.includes('events('))
      return {
        data: {
          groupByUrlname: {
            events: page(
              [
                {
                  id: after ? '2' : '1',
                  title: 'Meetup event',
                  description: '<p>ok &amp; fine</p>',
                  dateTime: '2025-01-01T12:00:00Z',
                  eventUrl: 'https://meetup.com/ocmgr/events/1',
                  eventHosts: [{ name: member.name, member }],
                },
              ],
              !after,
            ),
          },
        },
      };
    const parent = {
      id: String(body.variables?.id),
      title: 'Meetup event',
      eventUrl: 'https://meetup.com/ocmgr/events/1',
      group: { urlname: 'ocmgr' },
    };
    if (query.includes('event(id:') && !query.includes('rsvps('))
      return { data: { event: parent } };
    if (query.includes('rsvps('))
      return {
        data: {
          event: {
            ...parent,
            rsvps: page(
              [
                {
                  id: String(body.variables?.id) + (after ? 'b' : 'a'),
                  member,
                  updated: '2024-12-30T12:00:00Z',
                  body: 'PRIVATE MESSAGE TEXT',
                },
              ],
              !after,
            ),
          },
        },
      };
    return { data: { groupByUrlname: { id: '123', name: 'OCMGR', urlname: 'ocmgr' } } };
  });
}
