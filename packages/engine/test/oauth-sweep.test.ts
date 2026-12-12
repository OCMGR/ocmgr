import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { OAUTH_SWEEP_BATCH_SIZE, sweepOAuthStates } from '../src/oauth-jobs.js';

describe.skipIf(databaseUrl() === null)('OAuth attempt retention sweep', () => {
  let t: TestDatabase;
  beforeEach(async () => {
    t = await freshDatabase();
  });
  afterEach(async () => {
    await t?.close();
  });
  async function seed(workspace: string, days: number, consumed = false) {
    return t.db.tenant(workspace, async (tx) => {
      const connectionId = await seedConnection(tx);
      const [row] = await tx
        .insert(schema.oauthStates)
        .values({
          connectionId,
          kind: 'github',
          sessionId: 'session',
          stateHash: randomUUID(),
          expiresAt: sql`now() - (${days} * interval '1 day')`,
          consumedAt: consumed ? sql`now() - interval '40 days'` : null,
          // Also covers legacy consumed rows that still have ciphertext. No decrypt needed.
          verifierEnc: Buffer.from('opaque-test-ciphertext'),
        })
        .returning();
      if (!row) throw new Error('missing attempt fixture');
      return row;
    });
  }
  it('prunes eligible consumed and abandoned attempts across tenants, retaining younger metadata unchanged', async () => {
    const workspaces = [await seedWorkspace(t.system), await seedWorkspace(t.system)];
    const kept = [];
    for (const ws of workspaces) {
      await seed(ws, 31, true);
      await seed(ws, 31, false);
      kept.push(await seed(ws, 29, true), await seed(ws, 29, false), await seed(ws, -1, false));
    }
    expect(await t.db.sweeper(sweepOAuthStates)).toBe(4);
    expect(await t.db.sweeper(sweepOAuthStates)).toBe(0);
    const remaining = (
      await Promise.all(
        workspaces.map((ws) => t.db.tenant(ws, (tx) => tx.select().from(schema.oauthStates))),
      )
    ).flat();
    expect(remaining.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      kept.sort((a, b) => a.id.localeCompare(b.id)),
    );
  });
  it('uses the database clock and keeps the exact thirty-day cutoff', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      await tx.execute(sql`insert into oauth_states(connection_id, kind, state_hash, session_id, expires_at)
        select ${connectionId}, 'github', gen_random_uuid()::text, 'session', now() - interval '30 days' + delta
        from unnest(array[interval '-1 microsecond', interval '0', interval '1 microsecond']) delta`);
      await tx.execute(sql`set local role ocmgr_sweeper`);
      expect(await sweepOAuthStates(tx)).toBe(1);
      expect(await sweepOAuthStates(tx)).toBe(0);
    });
  });
  it('deletes at most 1000 oldest rows per batch and drains the remainder next time', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      await tx.execute(sql`insert into oauth_states(connection_id, kind, state_hash, session_id, expires_at)
        select ${connectionId}, 'github', gen_random_uuid()::text, 'session', now() - interval '31 days' - (n * interval '1 second')
        from generate_series(1, 1001) n`);
    });
    const [newest] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ id: schema.oauthStates.id })
        .from(schema.oauthStates)
        .orderBy(sql`expires_at desc`)
        .limit(1),
    );
    expect(OAUTH_SWEEP_BATCH_SIZE).toBe(1000);
    expect(await t.db.sweeper(sweepOAuthStates)).toBe(1000);
    expect(
      await t.db.tenant(ws, (tx) =>
        tx.select({ id: schema.oauthStates.id }).from(schema.oauthStates),
      ),
    ).toEqual([newest]);
    expect(await t.db.sweeper(sweepOAuthStates)).toBe(1);
    expect(await t.db.sweeper(sweepOAuthStates)).toBe(0);
  });
  it('concurrent sweeps do not double-count deletions', async () => {
    const ws = await seedWorkspace(t.system);
    await seed(ws, 31);
    const counts = await Promise.all([
      t.db.sweeper(sweepOAuthStates),
      t.db.sweeper(sweepOAuthStates),
    ]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await t.db.sweeper(sweepOAuthStates)).toBe(0);
  });
  it('times out on contention without deleting rows, then recovers on the next sweep', async () => {
    const ws = await seedWorkspace(t.system);
    const row = await seed(ws, 31);
    const client = await t.pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role ocmgr_app');
      await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
      await client.query('select id from oauth_states where id = $1 for update', [row.id]);
      await expect(
        t.db.sweeper(async (tx) => {
          const timeout = await tx.execute(sql`show statement_timeout`);
          expect(timeout.rows[0]?.statement_timeout).toBe('5s');
          await tx.execute(sql`set local statement_timeout = '100ms'`);
          return sweepOAuthStates(tx);
        }),
      ).rejects.toThrow();
      expect(
        await t.db.tenant(ws, (tx) =>
          tx
            .select({ id: schema.oauthStates.id })
            .from(schema.oauthStates)
            .where(eq(schema.oauthStates.id, row.id)),
        ),
      ).toEqual([{ id: row.id }]);
    } finally {
      await client.query('rollback');
      client.release();
    }
    expect(await t.db.sweeper(sweepOAuthStates)).toBe(1);
  });
});
