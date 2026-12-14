/**
 * A session the server ends mid-transaction is a database outage, not a bug.
 *
 * On the g3 load test (2026-12-13/14) every 500 from intake and from `/v1`
 * during the primary failover had the same shape in its trace: the statement
 * or COMMIT failed, then a ROLLBACK failed at once on the same client. drizzle's
 * `transaction()` throws that ROLLBACK's error in place of the original one, so
 * the caller saw "Client has encountered a connection error and is not
 * queryable" with no SQLSTATE: the intake retry skipped it and the classifier
 * called it INTERNAL. This drives real node-postgres and drizzle against a
 * terminated backend, so the shape asserted is the one the driver produces.
 */
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { classifyError, transientDatabaseError } from '../src/errors.js';

describe.skipIf(databaseUrl() === null)('a session ended inside a transaction', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => t?.close());

  it.each(['a statement', 'COMMIT'] as const)(
    'reports a lost session met at %s as a retryable DATABASE failure',
    async (where) => {
      const pool = new pg.Pool({ connectionString: t.url, max: 1 });
      const db = createDb(pool);
      try {
        const failure = await db
          .tenant(ws, async (tx) => {
            const [row] = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))
              .rows;
            const pid = Number(row?.pid);
            await t.superuser.query('select pg_terminate_backend($1::int)', [pid]);
            // Wait until the backend is gone, then give the client a moment to
            // read the server's goodbye, as an idle session in a failover does.
            for (let i = 0; i < 100; i++) {
              const { rows } = await t.superuser.query<{ n: number }>(
                'select count(*)::int as n from pg_stat_activity where pid = $1',
                [pid],
              );
              if (rows[0]?.n === 0) break;
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
            if (where === 'a statement') await tx.execute(sql`select 1`);
          })
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(failure).toBeInstanceOf(Error);
        expect(transientDatabaseError(failure)).toBe(true);
        expect(classifyError(failure)).toMatchObject({
          code: 'DATABASE',
          kind: 'database_unreachable',
          details: { retryAfterSeconds: 5 },
        });
      } finally {
        await pool.end();
      }
    },
  );
});
