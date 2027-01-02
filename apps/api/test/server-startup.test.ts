import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startServer } from '../src/server.js';

const mocks = vi.hoisted(() => ({ poolEnd: vi.fn(), appCreate: vi.fn() }));
vi.mock('pg', () => ({
  default: {
    Client: class {},
    Pool: class {
      end = mocks.poolEnd;
    },
  },
}));
vi.mock('@ocmgr/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ocmgr/db')>()),
  createDb: () => ({}),
}));
vi.mock('../src/app.js', () => ({ createApp: mocks.appCreate }));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.appCreate.mockReturnValue({ fetch: () => new Response('ok') });
});
afterEach(() => vi.restoreAllMocks());

it('rejects an occupied port without an unhandled server error and closes its pool', async () => {
  const busy = createServer();
  await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve));
  try {
    await expect(startServer({ port: (busy.address() as AddressInfo).port })).rejects.toMatchObject(
      { code: 'EADDRINUSE' },
    );
    expect(mocks.poolEnd).toHaveBeenCalledOnce();
  } finally {
    await new Promise<void>((resolve, reject) =>
      busy.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
it('closes the owned pool when application construction fails, preserving its error', async () => {
  const failure = new Error('application startup');
  mocks.appCreate.mockImplementation(() => {
    throw failure;
  });
  mocks.poolEnd.mockRejectedValue(new Error('pool close'));
  await expect(startServer({ port: 0 })).rejects.toBe(failure);
  expect(mocks.poolEnd).toHaveBeenCalledOnce();
});
it('releases a listening socket when startup logging fails', async () => {
  const failure = new Error('logging');
  let port = 0;
  await expect(
    startServer({
      port: 0,
      log: (message) => {
        port = Number(message.split(':').at(-1));
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
  expect(port).toBeGreaterThan(0);
  expect(mocks.poolEnd).toHaveBeenCalledOnce();
  const replacement = createServer();
  await new Promise<void>((resolve, reject) => {
    replacement.once('error', reject);
    replacement.listen(port, '127.0.0.1', resolve);
  });
  await new Promise<void>((resolve) => replacement.close(() => resolve()));
});
