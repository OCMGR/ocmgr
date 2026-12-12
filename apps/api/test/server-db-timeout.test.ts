import { createServer, type Socket } from 'node:net';
import { expect, it } from 'vitest';
import { startServer } from '../src/server.js';

it('returns a health failure and closes when its owned database pool cannot finish startup', async () => {
  const sockets = new Set<Socket>();
  const listener = createServer((socket) => {
    sockets.add(socket);
    // Drain startup bytes without replying, so the peer FIN is observable.
    socket.resume();
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('missing listener');
  const running = await startServer({
    databaseUrl: `postgres://test:test@127.0.0.1:${address.port}/test`,
    port: 0,
  });
  let closed = false;
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), 6500);
  try {
    const response = await fetch(`${running.url}/healthz`, { signal: abort.signal });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: 'error',
      database: 'unreachable',
      version: expect.stringMatching(/^0\.0\.0(?:\+[a-f0-9]+)?$/),
    });
    await running.close();
    closed = true;
    await expect.poll(() => sockets.size, { timeout: 1000 }).toBe(0);
  } finally {
    clearTimeout(deadline);
    for (const socket of sockets) socket.destroy();
    if (!closed) await running.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}, 10000);
