import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TenantTx } from '../src/tenant.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
async function insert(tx: TenantTx, connection: string, at: string) {
  const { rows } = await tx.execute<{ history_group_id: string }>(sql`
    insert into ingest_runs(connection_id, kind, status, started_at)
    values (${connection}::uuid, 'webhook', 'succeeded', ${at}::timestamptz)
    returning history_group_id`);
  return rows[0]?.history_group_id;
}

describe.skipIf(databaseUrl() === null)('run groups without per-delivery row locks', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await freshDatabase();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('inserts into an existing webhook day while the preceding delivery stays open', async () => {
    const ws = await seedWorkspace(h.system);
    const connection = await h.db.tenant(ws, seedConnection);
    const group = await h.db.tenant(ws, (tx) => insert(tx, connection, '2026-11-30T00:00:00Z'));
    expect(group).toEqual(expect.any(String));
    const release = gate();
    let firstGroup: string | undefined;
    const first = h.db.tenant(ws, async (tx) => {
      firstGroup = await insert(tx, connection, '2026-11-30T01:00:00Z');
      await release.promise;
    });
    try {
      await vi.waitFor(() => expect(firstGroup).toBe(group));
      const second = await h.db.tenant(ws, async (tx) => {
        // ON CONFLICT DO UPDATE would time out here before the first commit.
        await tx.execute(sql`set local lock_timeout = '200ms'`);
        return insert(tx, connection, '2026-11-30T02:00:00Z');
      });
      expect(second).toBe(group);
    } finally {
      release.release();
      await first;
    }
  });

  it('a first-of-day race re-reads the winner and retains the earliest timestamp', async () => {
    const ws = await seedWorkspace(h.system);
    const connection = await h.db.tenant(ws, seedConnection);
    const release = gate();
    let firstGroup: string | undefined;
    let secondPid = 0;
    const first = h.db.tenant(ws, async (tx) => {
      firstGroup = await insert(tx, connection, '2026-11-30T02:00:00Z');
      await release.promise;
    });
    let second: Promise<string | undefined> | undefined;
    try {
      await vi.waitFor(() => expect(firstGroup).toBeDefined());
      second = h.db.tenant(ws, async (tx) => {
        const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        secondPid = rows[0]?.pid ?? 0;
        // A cannot yet be seen. DO NOTHING waits, then the trigger must read again.
        return insert(tx, connection, '2026-11-30T01:00:00Z');
      });
      await vi.waitFor(
        async () => {
          const locks = await h.superuser.query(
            "select 1 from pg_locks where pid=$1 and locktype='transactionid' and not granted",
            [secondPid],
          );
          expect(locks.rowCount).toBe(1);
        },
        { timeout: 5000, interval: 20 },
      );
      release.release();
      await first;
      expect(await second).toBe(firstGroup);
      await h.db.tenant(ws, async (tx) => {
        const { rows } = await tx.execute<{ started_at: Date }>(
          sql`select started_at from ingest_run_groups`,
        );
        expect(rows.map((r) => new Date(r.started_at).toISOString())).toEqual([
          '2026-11-30T01:00:00.000Z',
        ]);
        expect(await insert(tx, connection, '2026-11-30T00:30:00Z')).toBe(firstGroup);
        const earlier = await tx.execute<{ started_at: Date }>(
          sql`select started_at from ingest_run_groups`,
        );
        expect(earlier.rows.map((r) => new Date(r.started_at).toISOString())).toEqual([
          '2026-11-30T00:30:00.000Z',
        ]);
      });
    } finally {
      release.release();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
    }
  });
});
