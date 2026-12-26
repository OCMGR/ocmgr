import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { lockSegmentRows } from '../src/labels.js';
import type { TenantTx } from '../src/tenant.js';
import {
  FenceUpgradeError,
  heldGraphFence,
  lockWorkspace,
  requireGraphFence,
  tryLockWorkspace,
} from '../src/workspace-lock.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it('coalesces in-flight acquisitions on one client and releases them after failure', async () => {
  const execute = vi
    .fn()
    .mockRejectedValueOnce(new Error('statement cancelled'))
    .mockResolvedValue({ rows: [{}] });
  const tx = { workspaceId: 'workspace-under-test', execute } as unknown as TenantTx;
  await expect(lockWorkspace(tx, 'shared')).rejects.toThrow('statement cancelled');
  await Promise.all([lockWorkspace(tx), lockWorkspace(tx, 'shared')]);
  expect(execute).toHaveBeenCalledTimes(2);
});

describe.skipIf(databaseUrl() === null)('Postgres 17 shared graph fence', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await freshDatabase();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('allows two shared holders while excluding an exclusive probe', async () => {
    const ws = await seedWorkspace(h.system);
    const held = gate(),
      release = gate();
    const first = h.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx, 'shared');
      held.release();
      await release.promise;
    });
    try {
      await held.promise;
      await h.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout = '2s'`);
        await lockWorkspace(tx, 'shared');
        expect(await heldGraphFence(tx)).toBe('shared');
      });
      const probe = await h.db.tenant(ws, (tx) =>
        tx.execute<{ acquired: boolean }>(sql`
        select pg_try_advisory_xact_lock(20260906, hashtext((${ws}::uuid)::text)) as acquired
      `),
      );
      expect(probe.rows[0]?.acquired).toBe(false);
    } finally {
      release.release();
      await first;
    }
  });

  it('a busy try neither sets ownership nor queues ahead of a later shared request', async () => {
    const ws = await seedWorkspace(h.system);
    const release = gate();
    let held = false;
    const first = h.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx, 'shared');
      held = true;
      await release.promise;
    });
    try {
      await vi.waitFor(() => expect(held).toBe(true));
      await h.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '200ms'`);
        expect(await tryLockWorkspace(tx, 'exclusive', 'profile.derived')).toBe(false);
        expect(await heldGraphFence(tx)).toBeUndefined();
        // Leave the failed try's transaction open too. Neither transaction
        // may prevent this third transaction from taking shared.
        await h.db.tenant(ws, async (later) => {
          await later.execute(sql`set local lock_timeout = '200ms'`);
          expect(await tryLockWorkspace(later, 'shared', 'routing.evaluate')).toBe(true);
          expect(await heldGraphFence(later)).toBe('shared');
        });
        await lockWorkspace(tx, 'shared');
        await expect(tryLockWorkspace(tx)).rejects.toThrow(FenceUpgradeError);
      });
    } finally {
      release.release();
      await first;
    }
    await h.db.tenant(ws, async (tx) => {
      await tx.execute(sql`savepoint before_try`);
      expect(await tryLockWorkspace(tx)).toBe(true);
      expect(await heldGraphFence(tx)).toBe('exclusive');
      await lockWorkspace(tx, 'shared');
      await tx.transaction(async (nested) => {
        expect(await tryLockWorkspace(Object.assign(nested, { workspaceId: ws }))).toBe(true);
      });
      const locks = await tx.execute<{ mode: string }>(sql`
        select mode from pg_locks where pid=pg_backend_pid() and locktype='advisory' and classid=20260906`);
      expect(locks.rows).toEqual([{ mode: 'ExclusiveLock' }]);
      await tx.execute(sql`rollback to savepoint before_try`);
      expect(await heldGraphFence(tx)).toBeUndefined();
      await lockWorkspace(tx, 'shared');
      await expect(tryLockWorkspace(tx)).rejects.toThrow(FenceUpgradeError);
    });
  });

  it('queues exclusive behind shared, and new shared behind the waiting exclusive', async () => {
    const ws = await seedWorkspace(h.system);
    const heldA = gate(),
      releaseA = gate(),
      startedB = gate(),
      heldB = gate(),
      releaseB = gate();
    let pidB = 0;
    const a = h.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx, 'shared');
      heldA.release();
      await releaseA.promise;
    });
    let b: Promise<void> | undefined;
    const tryShared = () =>
      h.db.tenant(ws, async (tx) => {
        const result = await tx.execute<{ acquired: boolean }>(sql`
        select pg_try_advisory_xact_lock_shared(20260906, hashtext((${ws}::uuid)::text)) as acquired
      `);
        return result.rows[0]?.acquired;
      });
    try {
      await heldA.promise;
      b = h.db.tenant(ws, async (tx) => {
        const result = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        pidB = result.rows[0]?.pid ?? 0;
        startedB.release();
        await lockWorkspace(tx);
        heldB.release();
        await releaseB.promise;
      });
      await startedB.promise;
      await vi.waitFor(
        async () => {
          const result = await h.superuser.query(
            "select 1 from pg_locks where pid=$1 and locktype='advisory' and classid=20260906 and not granted",
            [pidB],
          );
          expect(result.rowCount).toBe(1);
        },
        { timeout: 5000, interval: 20 },
      );
      // C must not jump ahead of B: this is the no-erasure-starvation contract.
      expect(await tryShared()).toBe(false);
      releaseA.release();
      await a;
      await heldB.promise;
      expect(await tryShared()).toBe(false);
      releaseB.release();
      await b;
      expect(await tryShared()).toBe(true);
    } finally {
      releaseA.release();
      releaseB.release();
      await Promise.allSettled([a, ...(b ? [b] : [])]);
    }
  });

  it('refuses upgrades and holds just one lock mode after shared under exclusive', async () => {
    const ws = await seedWorkspace(h.system);
    await h.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx, 'shared');
      await expect(lockWorkspace(tx)).rejects.toThrow(FenceUpgradeError);
      // Admin/whole-segment writers retain exclusive; only bounded evaluation
      // explicitly opts into inheriting a caller-held fence.
      await expect(lockSegmentRows(tx)).rejects.toThrow(FenceUpgradeError);
      await lockSegmentRows(tx, 'held');
      const rows = await tx.execute<{ mode: string }>(sql`
        select mode from pg_locks where pid=pg_backend_pid() and locktype='advisory' and classid=20260906
      `);
      expect(rows.rows).toEqual([{ mode: 'ShareLock' }]);
    });
    await h.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx);
      await lockWorkspace(tx, 'shared');
      await lockWorkspace(tx);
      const rows = await tx.execute<{ mode: string }>(sql`
        select mode from pg_locks where pid=pg_backend_pid() and locktype='advisory' and classid=20260906
      `);
      expect(rows.rows).toEqual([{ mode: 'ExclusiveLock' }]);
    });
  });

  it('follows nested handles, RELEASE and raw savepoint rollback on the same handle', async () => {
    const ws = await seedWorkspace(h.system);
    await h.db.tenant(ws, async (tx) => {
      await tx.execute(sql`savepoint before_fence`);
      await lockWorkspace(tx, 'shared');
      await tx.transaction(async (nested) => {
        const child = Object.assign(nested, { workspaceId: ws });
        await requireGraphFence(child);
        await expect(lockWorkspace(child)).rejects.toThrow(FenceUpgradeError);
      });
      await tx.execute(sql`rollback to savepoint before_fence`);
      expect(await heldGraphFence(tx)).toBeUndefined();
      await tx.transaction((nested) =>
        lockWorkspace(Object.assign(nested, { workspaceId: ws }), 'shared'),
      );
      await expect(lockWorkspace(tx)).rejects.toThrow(FenceUpgradeError);
      await tx.execute(sql`rollback to savepoint before_fence`);
      await requireGraphFence(tx);
      expect(await heldGraphFence(tx)).toBe('exclusive');
      await expect(
        tx.transaction(async (nested) => {
          await lockWorkspace(Object.assign(nested, { workspaceId: ws }), 'shared');
          throw new Error('rollback inner');
        }),
      ).rejects.toThrow('rollback inner');
      expect(await heldGraphFence(tx)).toBe('exclusive');
    });
  });

  it.each(['tenant', 'redactor'] as const)(
    'SQL defaults and explicit modes work as %s',
    async (role) => {
      const ws = await seedWorkspace(h.system);
      for (const shared of [false, true]) {
        await h.db[role](ws, async (tx) => {
          if (shared) await tx.execute(sql`select lock_workspace(${ws}::uuid, true)`);
          else await tx.execute(sql`select lock_workspace(${ws}::uuid)`);
          const result = await tx.execute<{ mode: string }>(sql`
          select mode from pg_locks where pid=pg_backend_pid() and locktype='advisory'
            and classid=20260906
        `);
          expect(result.rows).toEqual([{ mode: shared ? 'ShareLock' : 'ExclusiveLock' }]);
        });
      }
      const result = await h.superuser.query(
        "select oid::regprocedure::text as signature from pg_proc where proname='lock_workspace'",
      );
      expect(result.rows).toEqual([{ signature: 'lock_workspace(uuid,boolean)' }]);
    },
  );
});
