import { createServer, type Server } from 'node:http';
import { configureEgress } from '@ocmgr/egress';
import { afterEach, expect, it } from 'vitest';
import { DiscourseApiError, DiscourseClient } from '../src/client.js';

afterEach(() => configureEgress('allow'));

it('does not copy echoed API credentials from provider failures into import or verification errors', async () => {
  const client = new DiscourseClient({
    baseUrl: 'https://forum.example',
    apiKey: 'secret',
    apiUsername: 'system',
    pacing: 0,
    fetch: async () => Response.json({ errors: ['Api-Key secret was rejected'] }, { status: 401 }),
  });
  await expect(client.get('/users.json')).rejects.toThrow('http_401');
  await expect(client.get('/users.json')).rejects.not.toThrow('secret');
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

it('refuses private requests even when the client was created before deny was configured', async () => {
  const client = new DiscourseClient({
    baseUrl: 'http://127.0.0.1',
    apiKey: 'secret',
    apiUsername: 'system',
    pacing: 0,
    maxRetries: 0,
  });
  configureEgress('deny');
  await expect(client.get('/users.json')).rejects.toThrow('denied');
});

it('requires HTTPS for the admin API before opening a public transport under deny', async () => {
  let calls = 0;
  const client = new DiscourseClient({
    baseUrl: 'http://forum.example',
    apiKey: 'fixture',
    apiUsername: 'system',
    pacing: 0,
    fetch: async () => {
      calls++;
      return Response.json({});
    },
  });
  configureEgress('deny');
  await expect(client.get('/session/current.json')).rejects.toThrow('Use HTTPS');
  expect(calls).toBe(0);
});

it('never forwards Discourse API credentials through a cross-origin redirect in allow mode', async () => {
  const leaked: string[] = [];
  const destination = createServer((req, res) => {
    leaked.push(String(req.headers['api-key']));
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
  const target = await listen(destination);
  const source = createServer((_req, res) => {
    res.writeHead(302, { location: `${target}/stolen` });
    res.end();
  });
  const baseUrl = await listen(source);
  try {
    const client = new DiscourseClient({
      baseUrl,
      apiKey: 'secret',
      apiUsername: 'system',
      pacing: 0,
      maxRetries: 0,
    });
    await expect(client.get('/users.json')).rejects.toThrow();
    expect(leaked).toEqual([]);
  } finally {
    await Promise.all([close(source), close(destination)]);
  }
});

it('bounds chunked JSON and cancels the provider stream', async () => {
  let cancelled = false;
  const client = new DiscourseClient({
    baseUrl: 'https://forum.example',
    apiKey: 'secret',
    apiUsername: 'system',
    pacing: 0,
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            c.enqueue(new Uint8Array(1024 * 1024));
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
  });
  // Too large is not a rejected key.
  await expect(client.get('/session/current.json')).rejects.toThrow('response_too_large');
  expect(cancelled).toBe(true);
});

it('reports a 9 MiB body as response_too_large without retrying it', async () => {
  let calls = 0;
  const client = new DiscourseClient({
    baseUrl: 'https://forum.example',
    apiKey: 'secret',
    apiUsername: 'system',
    pacing: 0,
    sleep: async () => {},
    fetch: async () => {
      calls += 1;
      return new Response(new Uint8Array(9 * 1024 * 1024).fill(0x20));
    },
  });
  const failure = await client.get('/session/current.json').catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(DiscourseApiError);
  expect((failure as DiscourseApiError).code).toBe('response_too_large');
  expect(calls).toBe(1);
});

it('applies a body deadline to verification without a caller signal', async () => {
  let cancelled = false;
  let calls = 0;
  const sleeps: number[] = [];
  const client = new DiscourseClient({
    baseUrl: 'https://forum.example',
    apiKey: 'secret',
    apiUsername: 'system',
    pacing: 0,
    timeoutMs: 10,
    maxRetries: 1,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetch: async (_url, init) => {
      calls += 1;
      expect(init?.signal).toBeDefined();
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
      );
    },
  });
  // A stalled body is a transport failure, retried like one, then `network`.
  const failure = await client.get('/session/current.json').catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(DiscourseApiError);
  expect((failure as DiscourseApiError).code).toBe('network');
  expect(calls).toBe(2);
  expect(sleeps).toEqual([2000]);
  expect(cancelled).toBe(true);
});
