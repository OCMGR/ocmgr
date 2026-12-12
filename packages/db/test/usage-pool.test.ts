import { sql } from 'drizzle-orm';
import pg from 'pg';
import { expect, it } from 'vitest';
import { createSystemDb } from '../src/system.js';
import { createUsageWriter, usageRollupTenant } from '../src/usage.js';
import { databaseUrl, freshDatabase, seedWorkspace } from './harness.js';

it.skipIf(databaseUrl() === null)(
  'serializes concurrent rollups without exhausting a two-connection pool',
  async () => {
    const t = await freshDatabase();
    const pool = new pg.Pool({
      connectionString: t.url,
      max: 2,
      connectionTimeoutMillis: 1000,
      options: '-c statement_timeout=17000',
    });
    try {
      const ws = await seedWorkspace(t.system);
      const other = await seedWorkspace(t.system);
      const now = new Date('2026-09-27T12:00:00Z');
      for (const [id, count] of [
        [ws, 2],
        [other, 5],
      ] as const) {
        await t.db.tenant(id, (tx) =>
          tx.execute(
            sql`insert into audit_events(actor_type,action,subjects,created_at) select 'system','routing.card_sent','[]'::jsonb,${now.toISOString()}::timestamptz from generate_series(1,${count})`,
          ),
        );
      }
      const results = await Promise.allSettled([
        createUsageWriter(pool).rollup(ws, now),
        createUsageWriter(pool).rollup(ws, now),
      ]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      await createUsageWriter(pool).rollup(other, now);
      for (const [id, count] of [
        [ws, 2],
        [other, 5],
      ] as const) {
        const rows = await t.db.tenant(id, (tx) =>
          tx.execute<{ count: string }>(
            sql`select count::text from usage_days where day='2026-09-27' and metric='events_out'`,
          ),
        );
        expect(rows.rows).toEqual([{ count: String(count) }]);
      }
      const before = (
        await pool.query(
          "select current_user=session_user as owner, current_setting('statement_timeout') as timeout",
        )
      ).rows;
      expect(before).toEqual([{ owner: true, timeout: '17s' }]);
      const failWs = await seedWorkspace(t.system);
      await t.superuser.query('revoke select on observations from ocmgr_app');
      await expect(createUsageWriter(pool).rollup(failWs, now)).rejects.toMatchObject({
        cause: { code: '42501' },
      });
      await t.superuser.query('grant select on observations to ocmgr_app');
      expect(
        (await t.db.tenant(failWs, (tx) => tx.execute(sql`select * from usage_days`))).rows,
      ).toEqual([]);
      const after = (
        await pool.query(
          "select current_user=session_user as owner, current_setting('statement_timeout') as timeout",
        )
      ).rows;
      expect(after).toEqual(before);
    } finally {
      await pool.end();
      await t.close();
    }
  },
);

/*
 * The check above reads the pooled connection after the transaction has ended,
 * when `SET LOCAL` is gone whatever the adapter did, so
 * it proves nothing about the restore *inside* the rollup's owner transaction.
 * That restore is what keeps the usage_days upsert after `tenant()` running as
 * the owner rather than as `ocmgr_app`. Read the role and timeout in the same
 * transaction, right after the adapter returns — and right after it throws a
 * JavaScript error that a caller catches.
 */
it.skipIf(databaseUrl() === null)(
  "restores the owner's role and statement timeout inside the rollup transaction",
  async () => {
    const t = await freshDatabase();
    const pool = new pg.Pool({
      connectionString: t.url,
      max: 1,
      options: '-c statement_timeout=17000',
    });
    try {
      const ws = await seedWorkspace(t.system);
      const state = sql`select current_user = session_user as owner, current_user as role,
        current_setting('statement_timeout') as timeout`;
      const seen = await createSystemDb(pool).transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true)`);
        const before = (await tx.execute(state)).rows[0];
        const adapter = usageRollupTenant(tx, ws);
        const inside = await adapter.tenant(
          ws,
          async (inner) => (await inner.execute(state)).rows[0],
        );
        const afterSuccess = (await tx.execute(state)).rows[0];
        const thrown = await adapter
          .tenant(ws, async (inner) => {
            await inner.execute(sql`select 1`);
            throw new Error('a JavaScript failure inside the tenant read');
          })
          .catch((error: unknown) => error);
        const afterError = (await tx.execute(state)).rows[0];
        return { before, inside, afterSuccess, thrown, afterError };
      });
      expect(seen.before).toMatchObject({ owner: true, timeout: '17s' });
      expect(seen.inside).toMatchObject({ owner: false, role: 'ocmgr_app', timeout: '30s' });
      expect(seen.afterSuccess).toEqual(seen.before);
      expect(seen.thrown).toBeInstanceOf(Error);
      expect(seen.afterError).toEqual(seen.before);
      // And the pooled connection the transaction ran on is the owner's again.
      const pooled = (
        await pool.query(
          "select current_user = session_user as owner, current_setting('statement_timeout') as timeout",
        )
      ).rows;
      expect(pooled).toEqual([{ owner: true, timeout: '17s' }]);
    } finally {
      await pool.end();
      await t.close();
    }
  },
);

/*
 * Restoring `role` to `none` would lose any role the caller already holds.
 * A caller holding a role of its own (here the sweeper, with a statement
 * timeout set locally) gets that role and timeout back: after success, after
 * a JavaScript error it catches, and after a SQL error rolled back to a
 * savepoint.
 */
it.skipIf(databaseUrl() === null)(
  'restores exactly the role and timeout the caller held, not the session default',
  async () => {
    const t = await freshDatabase();
    const pool = new pg.Pool({
      connectionString: t.url,
      max: 1,
      options: '-c statement_timeout=17000',
    });
    try {
      const ws = await seedWorkspace(t.system);
      const state = sql`select current_user as role, current_setting('role') as setting,
        current_setting('statement_timeout') as timeout`;
      const seen = await createSystemDb(pool).transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true)`);
        await tx.execute(sql`set local role ocmgr_sweeper; set local statement_timeout = '9s'`);
        const before = (await tx.execute(state)).rows[0];
        const adapter = usageRollupTenant(tx, ws);
        const inside = await adapter.tenant(
          ws,
          async (inner) => (await inner.execute(state)).rows[0],
        );
        const afterSuccess = (await tx.execute(state)).rows[0];
        await adapter
          .tenant(ws, async () => {
            throw new Error('a JavaScript failure inside the tenant read');
          })
          .catch(() => undefined);
        const afterError = (await tx.execute(state)).rows[0];
        const sqlFailure = await tx
          .transaction((savepoint) =>
            usageRollupTenant(savepoint, ws).tenant(ws, (inner) => inner.execute(sql`select 1/0`)),
          )
          .catch((error: unknown) => error);
        const afterSqlError = (await tx.execute(state)).rows[0];
        return { before, inside, afterSuccess, afterError, sqlFailure, afterSqlError };
      });
      expect(seen.before).toEqual({
        role: 'ocmgr_sweeper',
        setting: 'ocmgr_sweeper',
        timeout: '9s',
      });
      expect(seen.inside).toMatchObject({ role: 'ocmgr_app', timeout: '30s' });
      expect(seen.afterSuccess).toEqual(seen.before);
      expect(seen.afterError).toEqual(seen.before);
      expect(seen.sqlFailure).toMatchObject({ cause: { code: '22012' } });
      expect(seen.afterSqlError).toEqual(seen.before);
      // Nothing outlives the transaction on the pooled connection.
      const pooled = (
        await pool.query(
          "select current_user = session_user as owner, current_setting('statement_timeout') as timeout",
        )
      ).rows;
      expect(pooled).toEqual([{ owner: true, timeout: '17s' }]);
    } finally {
      await pool.end();
      await t.close();
    }
  },
);
