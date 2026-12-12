import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/migrate.js';
import { schema } from '../src/system.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

describe.skipIf(databaseUrl() === null)('OAuth retention grants', () => {
  let t: TestDatabase;
  let ws: string;
  let connectionId: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx));
  });
  afterAll(async () => {
    await t?.close();
  });
  it('bounds DELETE even with a tenant GUC, retaining the exact thirty-day boundary', async () => {
    // One transaction fixes now(), including the microsecond boundary in the policy.
    const client = await t.pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role ocmgr_app');
      await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
      const inserted = await client.query(
        `
        insert into oauth_states(connection_id, kind, state_hash, session_id, expires_at)
        select $1, 'github', gen_random_uuid()::text, 'session', now() - interval '30 days' + delta
        from unnest(array[interval '-1 microsecond', interval '0', interval '1 microsecond', interval '31 days']) delta
        returning id, expires_at < now() - interval '30 days' as eligible`,
        [connectionId],
      );
      await client.query('set local role ocmgr_sweeper');
      const removed = await client.query('delete from oauth_states returning id');
      expect(removed.rows).toEqual(
        inserted.rows.filter((r) => r.eligible).map((r) => ({ id: r.id })),
      );
      expect(removed.rowCount).toBe(1);
    } finally {
      await client.query('rollback');
      client.release();
    }
  });
  it('grants only id/expiry reads and DELETE, never secrets, UPDATE or history access', async () => {
    const columns = await t.pool.query(`select column_name from information_schema.column_privileges
      where grantee = 'ocmgr_sweeper' and table_schema = 'public' and table_name = 'oauth_states'
      and privilege_type = 'SELECT' order by column_name`);
    expect(columns.rows.map((r) => r.column_name)).toEqual(['expires_at', 'id']);
    await expect(
      t.db.sweeper((tx) => tx.execute(sql`select id, expires_at from oauth_states`)),
    ).resolves.toBeDefined();
    for (const column of ['verifier_enc', 'session_id', 'state_hash', 'connection_id']) {
      await expect(
        t.db.sweeper((tx) => tx.execute(sql`select ${sql.identifier(column)} from oauth_states`)),
      ).rejects.toThrow();
    }
    await expect(
      t.db.sweeper((tx) => tx.execute(sql`update oauth_states set verifier_enc = null`)),
    ).rejects.toThrow();
    await expect(
      t.db.sweeper((tx) => tx.execute(sql`update oauth_states set expires_at = now()`)),
    ).rejects.toThrow();
    for (const table of ['observations', 'audit_events']) {
      await expect(
        t.db.sweeper((tx) => tx.execute(sql`delete from ${sql.identifier(table)}`)),
      ).rejects.toThrow();
    }
  });
  it('does not grant the tenant app DELETE even for eligible attempts', async () => {
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.oauthStates).values({
        connectionId,
        kind: 'github',
        stateHash: randomUUID(),
        sessionId: 'session',
        expiresAt: new Date(Date.now() - 31 * 86_400_000),
      }),
    );
    await expect(t.db.tenant(ws, (tx) => tx.delete(schema.oauthStates))).rejects.toThrow();
  });
  it('applies the fresh chain as a non-superuser, repeats safely and has the expiry index', async () => {
    expect(
      (await t.pool.query('select rolsuper from pg_roles where rolname = current_user')).rows[0]
        ?.rolsuper,
    ).toBe(false);
    await runMigrations(t.pool);
    const index = await t.pool.query(
      "select indexdef from pg_indexes where indexname = 'oauth_states_expiry_idx'",
    );
    expect(index.rows[0]?.indexdef).toContain('(expires_at, id)');
    const policies = await t.pool.query(
      "select permissive from pg_policies where tablename = 'oauth_states' and policyname = 'oauth_retention_bound'",
    );
    expect(policies.rows).toEqual([{ permissive: 'RESTRICTIVE' }]);
  });
});
