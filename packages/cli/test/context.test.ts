import { createServer, type Socket } from 'node:net';
import { expect, it } from 'vitest';
import { openHandles, requireWorkspace } from '../src/context.js';
import { EnvSchema } from '../src/doctor/env.js';

const env = { DATABASE_URL: 'postgres://user:password@localhost:5432/test' };

it('labels and sizes each process pool without opening a database connection', async () => {
  for (const purpose of ['cli', 'api', 'worker'] as const) {
    for (const override of [undefined, '', '16']) {
      const h = openHandles({ ...env, OCMGR_DB_POOL_SIZE: override }, purpose);
      try {
        expect(h.pool.options.application_name).toBe(`ocmgr-${purpose}`);
        expect(h.pool.options.max).toBe(
          override ? 16 : purpose === 'api' ? 10 : purpose === 'worker' ? 16 : 4,
        );
        expect(h.pool.totalCount).toBe(0);
      } finally {
        await h.close();
      }
    }
  }
  const h = openHandles(env);
  expect(h.pool.options.application_name).toBe('ocmgr-cli');
  expect(h.pool.options.max).toBe(4);
  await h.close();
});

it.each(['0', '1', '-1', '1.5', 'invalid', 'Infinity'])(
  'rejects invalid pool size %s in runtime and doctor',
  (size) => {
    const invalid = { ...env, OCMGR_DB_POOL_SIZE: size };
    expect(() => openHandles(invalid)).toThrow(
      'OCMGR_DB_POOL_SIZE must be an integer of at least 2',
    );
    expect(EnvSchema.safeParse(invalid).success).toBe(false);
  },
);

it('canonicalises an uppercase workspace id, flag or environment', () => {
  // The id leaves the database as a string — an Outpost tenant, for one — and
  // the worker names that tenant in lowercase, as Postgres prints a uuid.
  const upper = 'ABCDEF00-0000-4000-8000-0000000000AA';
  expect(requireWorkspace(upper, {})).toBe(upper.toLowerCase());
  expect(requireWorkspace(undefined, { OCMGR_WORKSPACE: upper })).toBe(upper.toLowerCase());
});

it('bounds pool acquisition when a database socket accepts but never answers startup', async () => {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test listener');
  const h = openHandles(
    { DATABASE_URL: `postgres://test:test@127.0.0.1:${address.port}/test` },
    'api',
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = h.pool.connect().then(
    (client) => {
      client.release();
      return 'connected';
    },
    (error: Error) => error,
  );
  try {
    expect(
      await Promise.race([
        result,
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve('stalled'), 6500);
        }),
      ]),
    ).toMatchObject({ message: expect.stringMatching(/timeout/i) });
    expect(h.pool.totalCount).toBe(0);
    expect(h.pool.waitingCount).toBe(0);
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await result;
    await h.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 10000);
