import { createServer, type Socket } from 'node:net';
import { expect, it, vi } from 'vitest';

it('lets the standalone migration entrypoint fail and close a stalled startup connection', async () => {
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
  vi.stubEnv('DATABASE_URL', `postgres://test:test@127.0.0.1:${address.port}/test`);
  const work = import('../src/bin/migrate.js').then(
    () => 'completed',
    (error) => error,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      work,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('stalled'), 6500);
      }),
    ]);
    expect(outcome).toMatchObject({ message: expect.stringMatching(/timeout/i) });
    // Import rejects after the entrypoint's finally has awaited pool.end().
    await expect.poll(() => sockets.size, { timeout: 1000 }).toBe(0);
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await work;
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}, 10000);
