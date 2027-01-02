/**
 * `createAuthPool` sets its role in pg-pool's awaited `onConnect` hook.
 * The `connect` event is not awaited, so using it would send the first
 * statement while `set role` was still running. pg 8 queues it and warns
 * ("client.query() when the client is already executing a query"); pg 9
 * refuses it.
 */
import { createServer, type Socket } from 'node:net';
import { tolerateLostConnections } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  type TestDatabase,
  UNUSUAL_SETTINGS,
} from '../../db/test/harness.js';
import { createAuth, createAuthPool } from '../src/config.js';
import { resolveSession } from '../src/index.js';
import { authHarness, jar } from './harness.js';

it.skipIf(databaseUrl() === null)(
  'signs somebody in on a server that writes dates its own way',
  async () => {
    const h = await authHarness({ settings: UNUSUAL_SETTINGS });
    try {
      const body = { email: 'day-first@example.test', callbackURL: '/' };
      await h.call('/auth/sign-in/magic-link', { body });
      const followed = await h.call(h.links[0]?.url as string);
      const session = await resolveSession(
        h.auth,
        new Headers({ cookie: jar([], followed.cookies).join('; ') }),
      );
      expect(session).toMatchObject({ email: body.email });
    } finally {
      await h.close();
    }
  },
);

describe.skipIf(databaseUrl() === null)('the auth pool', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('is ocmgr_auth before a caller’s first statement, which never waits behind set role', async () => {
    type Internals = { _activeQuery?: unknown; _queryQueue?: unknown[] };
    const busy: string[] = [];
    const query = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const self = this as unknown as Internals;
      if (self._activeQuery || (self._queryQueue?.length ?? 0) > 0) busy.push(String(args[0]));
      return (query as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof query);
    const pool = createAuthPool(t.url);
    try {
      const results = await Promise.all(
        Array.from({ length: 5 }, () => pool.query<{ u: string }>('select current_user as u')),
      );
      expect(results.map((r) => r.rows[0]?.u)).toEqual(Array(5).fill('ocmgr_auth'));
      expect(busy).toEqual([]);
    } finally {
      spy.mockRestore();
      await pool.end();
    }
  });

  it('applies the auth statement budget after switching to the restricted role', async () => {
    const pool = createAuthPool(t.url);
    try {
      const setting = await pool.query<{ timeout: string }>(
        "select current_setting('statement_timeout') as timeout",
      );
      expect(setting.rows[0]?.timeout).toBe('10s');
      await expect(pool.query('select pg_sleep(10.1)')).rejects.toMatchObject({ code: '57014' });
      expect((await pool.query('select 1 as ok')).rows[0]?.ok).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it('gets back the connection of a transaction whose begin met an ended session', async () => {
    // Better Auth's adapter runs its transactions on this handle. Drizzle's
    // pool transaction sends `begin` outside the try/finally that releases its
    // client. Without connection recovery, an ended server session would leave
    // an auth-pool slot checked out permanently.
    const pool = tolerateLostConnections(new pg.Pool({ connectionString: t.url, max: 1 }));
    const auth = createAuth({
      pool,
      secret: 'auth-pool-begin-test-secret-0123456789',
      publicUrl: 'https://ocmgr.test',
      createWorkspace: async () => {
        throw new Error('not in this test');
      },
      log: () => undefined,
    });
    const pidOf = () =>
      auth.db.transaction(async (tx) => {
        const [row] = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows;
        return Number(row?.pid);
      });
    try {
      await auth.ready;
      for (let i = 0; i < 3; i++) {
        await t.superuser.query('select pg_terminate_backend($1::int)', [await pidOf()]);
        await auth.db.transaction((tx) => tx.execute(sql`select 1`)).catch(() => undefined);
        const next = await Promise.race([
          pidOf().then(() => 'served'),
          new Promise((resolve) => setTimeout(() => resolve('pool exhausted'), 5_000)),
        ]);
        expect(next).toBe('served');
      }
    } finally {
      await Promise.race([pool.end(), new Promise((resolve) => setTimeout(resolve, 1_000))]);
    }
  });

  it('fails the caller, rather than serving it, when a connection cannot become the role', async () => {
    const role = `not_auth_${process.pid}`;
    await t.superuser.query(`create role ${role} login password 'not-auth'`);
    await t.superuser.query(`grant connect on database ${t.name} to ${role}`);
    const url = new URL(t.url);
    url.username = role;
    url.password = 'not-auth';
    const pool = createAuthPool(url.toString());
    try {
      await expect(pool.query('select current_user')).rejects.toThrow(
        /permission denied|must be member/,
      );
    } finally {
      await pool.end();
      await t.superuser.query(`drop owned by ${role}`).catch(() => undefined);
      await t.superuser.query(`drop role if exists ${role}`).catch(() => undefined);
    }
  });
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
  const pool = createAuthPool(`postgres://test:test@127.0.0.1:${address.port}/test`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = pool.connect().then(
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
    expect(pool.totalCount).toBe(0);
    expect(pool.waitingCount).toBe(0);
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await result;
    await pool.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 10000);
