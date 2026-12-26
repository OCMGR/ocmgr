import { createServer, type Socket } from 'node:net';
import type { TenantDb } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { expect, it, vi } from 'vitest';
import { usageRollupJob } from '../src/usage.js';

const workspaceId = '00000000-0000-4000-8000-000000000001';
// Workspace discovery is healthy; only the job's separate writer pool stalls.
const db = {
  sweeper: async (read: (tx: unknown) => Promise<unknown>) =>
    read({ execute: async () => ({ rows: [{ id: workspaceId }] }) }),
} as unknown as TenantDb;
it('releases a rollup writer stalled during database startup', async () => {
  const sockets = new Set<Socket>();
  let accepted = false;
  const listener = createServer((socket) => {
    accepted = true;
    sockets.add(socket);
    // Drain startup bytes without replying, so the peer FIN is observable.
    socket.resume();
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('missing listener');
  const connectionString = `postgres://test:test@127.0.0.1:${address.port}/test`;
  const job = usageRollupJob({ db, connectionString, env: {} });
  const log = vi.fn();
  const work = job.run({}, { log } as unknown as JobContext).then(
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
    expect(accepted).toBe(true);
    expect(outcome).toMatchObject({
      message: 'Usage rollup failed for every workspace',
    });
    // run() returns only after its finally block has awaited pool.end().
    await expect.poll(() => sockets.size, { timeout: 1000 }).toBe(0);
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await work;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}, 10_000);
