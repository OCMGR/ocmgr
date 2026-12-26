/**
 * A session the server ends must not end the process (`tolerateLostConnections`).
 *
 * node-postgres reports a terminated session as an `error` event — on the pool
 * for an idle client, on the client for a checked-out one — and an `error`
 * event nobody listens for is thrown from a socket callback. Without a
 * listener, either case would crash `serve`, `worker` or stdio MCP on a
 * Postgres restart instead of letting it reconnect.
 */
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DatabaseDeadlineError, withDatabaseDeadline } from '../src/deadline.js';
import { createSystemDb, createWorkspace } from '../src/system.js';
import { createDb } from '../src/tenant.js';
import { databaseUrl, freshDatabase, type TestDatabase } from './harness.js';

const ws = '0b0e5d6a-3c1f-4a52-9d0e-6f2b7c8d9e10';

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe.skipIf(databaseUrl() === null)('a lost database session', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
    await createWorkspace(t.system, { id: ws, name: 'Lost', slug: 'lost' });
  });
  afterAll(async () => t?.close());

  const terminate = (pid: number) =>
    t.superuser.query('select pg_terminate_backend($1::int)', [pid]);
  const backendPid = async (db: ReturnType<typeof createDb>) =>
    db.tenant(ws, async (tx) => {
      const [row] = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows;
      return Number(row?.pid);
    });

  it('ends a stalled intake transaction and leaves the pool usable', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 1, connectionTimeoutMillis: 5000 });
    const db = createDb(pool);
    try {
      let sleepingPid: number | undefined;
      const end = performance.now() + 1000;
      await expect(
        withDatabaseDeadline({ remainingMs: () => end - performance.now() }, () =>
          db.tenant(ws, async (tx) => {
            const result = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
            sleepingPid = result.rows[0]?.pid;
            // Defeat the server-side statement timer to exercise socket cancellation.
            await tx.execute(sql`set local statement_timeout = 0`);
            await tx.execute(sql`select pg_sleep(30)`);
          }),
        ),
      ).rejects.toBeInstanceOf(DatabaseDeadlineError);
      const nextPid = await backendPid(db);
      expect(sleepingPid).toBeDefined();
      expect(nextPid).not.toBe(sleepingPid);
      expect(pool.idleCount).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it('drops an idle pooled connection the server ended and reconnects', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 2 });
    const db = createDb(pool);
    try {
      const pid = await backendPid(db);
      expect(pool.idleCount).toBe(1);
      await terminate(pid);
      await until(() => pool.totalCount === 0);
      expect(await backendPid(db)).not.toBe(pid);
    } finally {
      await pool.end();
    }
  });

  it('evicts idle siblings on the first shutdown but leaves a borrowed session usable', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 3 });
    createDb(pool);
    const clients = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
    const [ended, idle, borrowed] = clients;
    if (!ended || !idle || !borrowed) throw Error('missing clients');
    let released = false;
    try {
      const pid = Number((await ended.query('select pg_backend_pid() as pid')).rows[0].pid);
      ended.release();
      idle.release();
      await terminate(pid);
      await until(() => pool.totalCount === 1);
      expect(pool.idleCount).toBe(0);
      expect((await borrowed.query('select 1 as n')).rows).toEqual([{ n: 1 }]);
      borrowed.release();
      released = true;
    } finally {
      if (!released) borrowed.release(true);
      await pool.end();
    }
  });

  it.each(['transaction', 'session'] as const)(
    'verifies 25006 from a read-only %s before evicting clients',
    async (scope) => {
      const pool = new pg.Pool({ connectionString: t.url, max: 2 });
      createDb(pool);
      const client = await pool.connect(),
        idle = await pool.connect();
      let released = false;
      try {
        idle.release();
        if (scope === 'session') await client.query('set default_transaction_read_only = on');
        await client.query(scope === 'transaction' ? 'begin read only' : 'begin');
        await expect(
          client.query('create table failover_write_probe (n int)'),
        ).rejects.toMatchObject({ code: '25006' });
        expect(pool.idleCount).toBe(1);
        expect(pool.totalCount).toBe(2);
        await client.query('rollback');
        client.release();
        released = true;
        if (scope === 'session') await until(() => pool.totalCount === 0);
        else {
          await until(() => pool.idleCount === 2);
          expect(pool.totalCount).toBe(2);
        }
        expect((await pool.query('select pg_is_in_recovery() as standby')).rows).toEqual([
          { standby: false },
        ]);
      } finally {
        if (!released) client.release(true);
        await pool.end();
      }
    },
  );

  // Lost sessions must remain visible in logs: one line each, class and code only.
  it('says once on stderr that a session was lost, without connection details', async () => {
    const lines: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk, ...rest) => {
      if (String(chunk).startsWith('ocmgr: a database connection')) {
        lines.push(String(chunk));
        return true;
      }
      return (write as (c: unknown, ...r: unknown[]) => boolean)(chunk, ...rest);
    });
    const pool = new pg.Pool({ connectionString: t.url, max: 2 });
    const db = createDb(pool);
    try {
      await terminate(await backendPid(db));
      await until(() => pool.totalCount === 0);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/\(\w+ 57P01\)/);
      const { host, port, username, pathname } = new URL(t.url);
      for (const detail of [host, port, username, pathname.slice(1)].filter((d) => d !== ''))
        expect(lines[0]).not.toContain(detail);
    } finally {
      spy.mockRestore();
      await pool.end();
    }
  });

  it('fails the transaction whose connection was ended, and only that', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 1 });
    const db = createDb(pool);
    try {
      let pid = 0;
      await expect(
        db.tenant(ws, async (tx) => {
          const [row] = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))
            .rows;
          pid = Number(row?.pid);
          await terminate(pid);
          await new Promise((resolve) => setTimeout(resolve, 200));
          await tx.execute(sql`select 1`);
        }),
      ).rejects.toThrow();
      // The broken client was discarded, so the one-connection pool serves again.
      expect(await backendPid(db)).not.toBe(pid);
    } finally {
      await pool.end();
    }
  });

  it('returns the client of a transaction whose begin met an ended session', async () => {
    // The next transaction after a termination usually gets the dead client
    // before its pool has noticed, and fails on `begin`. drizzle sends that
    // outside the try/finally that releases its client, so a one-connection
    // pool would then wait for ever on the checkout after it.
    const pool = new pg.Pool({ connectionString: t.url, max: 1 });
    const db = createDb(pool);
    try {
      for (let i = 0; i < 5; i++) {
        await terminate(await backendPid(db));
        await db.tenant(ws, (tx) => tx.execute(sql`select 1`)).catch(() => undefined);
        const next = await Promise.race([
          backendPid(db).then(() => 'served'),
          new Promise((resolve) => setTimeout(() => resolve('pool exhausted'), 5_000)),
        ]);
        expect(next).toBe('served');
      }
    } finally {
      // A leaked client would hold `end()` open for ever too.
      await Promise.race([pool.end(), new Promise((resolve) => setTimeout(resolve, 1_000))]);
    }
  });

  it('returns the client of a system transaction whose begin met an ended session', async () => {
    // The hosting writer's transactions run on `serve`'s shared pool, and
    // web sign-up's workspace creation on Better Auth's: drizzle's own pool
    // transaction would leak a slot of either on every failed `begin`.
    const pool = new pg.Pool({ connectionString: t.url, max: 1 });
    const system = createSystemDb(pool);
    const pidOf = () =>
      system.transaction(async (tx) => {
        const [row] = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows;
        return Number(row?.pid);
      });
    try {
      for (let i = 0; i < 5; i++) {
        await terminate(await pidOf());
        await system.transaction((tx) => tx.execute(sql`select 1`)).catch(() => undefined);
        const next = await Promise.race([
          pidOf().then(() => 'served'),
          new Promise((resolve) => setTimeout(() => resolve('pool exhausted'), 5_000)),
        ]);
        expect(next).toBe('served');
      }
      // A rollback the callback asked for still rolls back, and keeps the client.
      const sentinel = new Error('dry run');
      await expect(
        system.transaction(async (tx) => {
          await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true)`);
          await tx.execute(sql`update workspaces set name = 'Renamed' where id = ${ws}`);
          throw sentinel;
        }),
      ).rejects.toBe(sentinel);
      const name = await system.transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true)`);
        const [row] = (
          await tx.execute<{ name: string }>(sql`select name from workspaces where id = ${ws}`)
        ).rows;
        return row?.name;
      });
      expect(name).toBe('Lost');
    } finally {
      await Promise.race([pool.end(), new Promise((resolve) => setTimeout(resolve, 1_000))]);
    }
  });

  it('guards the owner-role pools the hosting and usage writers hold', async () => {
    const pool = new pg.Pool({ connectionString: t.url, max: 1 });
    const system = createSystemDb(pool);
    try {
      const [row] = (await system.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))
        .rows;
      await terminate(Number(row?.pid));
      await until(() => pool.totalCount === 0);
    } finally {
      await pool.end();
    }
  });
});
