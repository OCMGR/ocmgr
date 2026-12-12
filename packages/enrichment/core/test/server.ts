import { createServer, type IncomingMessage } from 'node:http';
export async function fakeProvider(
  handler: (
    req: IncomingMessage,
    body: Record<string, unknown>,
  ) => { status?: number; body?: unknown; headers?: Record<string, string> },
) {
  const requests: { path: string; body: Record<string, unknown>; key: string | undefined }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : {};
    requests.push({
      path: req.url ?? '',
      body,
      key: req.headers['x-api-key'] as string | undefined,
    });
    const result = handler(req, body);
    res.writeHead(result.status ?? 200, { 'content-type': 'application/json', ...result.headers });
    res.end(JSON.stringify(result.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test server');
  const fetcher: typeof fetch = (url, init) => {
    const target = new URL(String(url));
    return fetch(`http://127.0.0.1:${address.port}${target.pathname}${target.search}`, init);
  };
  return {
    requests,
    fetch: fetcher,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
        server.closeAllConnections();
      }),
  };
}
