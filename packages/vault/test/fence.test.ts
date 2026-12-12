import { randomBytes } from 'node:crypto';
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  checkCanaries,
  createVault,
  ensureWorkspaceKey,
  FenceUpgradeError,
  heldVaultFence,
  lockWorkspace,
} from '../src/index.js';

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

describe.skipIf(databaseUrl() === null)('Postgres 17 shared vault fence', () => {
  let h: TestDatabase;
  const keys = `fence:${randomBytes(32).toString('base64')}`;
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
        expect(await heldVaultFence(tx)).toBe('shared');
      });
      const probe = await h.db.tenant(ws, (tx) =>
        tx.execute<{ acquired: boolean }>(sql`
        select pg_try_advisory_xact_lock(20260910, hashtext((${ws}::uuid)::text)) as acquired
      `),
      );
      expect(probe.rows[0]?.acquired).toBe(false);
    } finally {
      release.release();
      await first;
    }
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
        select pg_try_advisory_xact_lock_shared(20260910, hashtext((${ws}::uuid)::text)) as acquired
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
            "select 1 from pg_locks where pid=$1 and locktype='advisory' and classid=20260910 and not granted",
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
      const rows = await tx.execute<{ mode: string }>(sql`
        select mode from pg_locks where pid=pg_backend_pid() and locktype='advisory' and classid=20260910
      `);
      expect(rows.rows).toEqual([{ mode: 'ShareLock' }]);
    });
    await h.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx);
      await lockWorkspace(tx, 'shared');
      await lockWorkspace(tx);
      const rows = await tx.execute<{ mode: string }>(sql`
        select mode from pg_locks where pid=pg_backend_pid() and locktype='advisory' and classid=20260910
      `);
      expect(rows.rows).toEqual([{ mode: 'ExclusiveLock' }]);
    });
  });

  it('tracks actual lock ownership across nested transactions and savepoint rollbacks', async () => {
    const ws = await seedWorkspace(h.system);
    const vault = createVault({ masterKeys: keys });
    await h.db.tenant(ws, async (tx) => {
      await tx.execute(sql`savepoint before_key`);
      await vault.forWorkspace(tx);
      await tx.transaction(async (nested) => {
        const child = Object.assign(nested, { workspaceId: ws });
        await expect(lockWorkspace(child)).rejects.toThrow(FenceUpgradeError);
      });
      await tx.execute(sql`rollback to savepoint before_key`);
      expect(await heldVaultFence(tx)).toBeUndefined();
      // Loading on the same JS handle must recreate the rolled-back key and fence.
      await vault.forWorkspace(tx);
      expect(await tx.select().from(schema.workspaceKeys)).toHaveLength(1);
      const probe = await h.db.tenant(ws, (other) =>
        other.execute<{ acquired: boolean }>(
          sql`select pg_try_advisory_xact_lock(20260910, hashtext(${ws}::uuid::text)) as acquired`,
        ),
      );
      expect(probe.rows[0]?.acquired).toBe(false);
      await tx.execute(sql`rollback to savepoint before_key`);
      await tx.transaction((nested) =>
        lockWorkspace(Object.assign(nested, { workspaceId: ws }), 'shared'),
      );
      // RELEASE transfers the child's lock to its parent.
      await expect(lockWorkspace(tx)).rejects.toThrow(FenceUpgradeError);
    });
  });

  it('converges concurrent lazy creation on one key and a matching canary', async () => {
    const ws = await seedWorkspace(h.system);
    const bothShared = gate();
    let arrived = 0;
    const create = () =>
      h.db.tenant(ws, async (tx) => {
        await lockWorkspace(tx, 'shared');
        if (++arrived === 2) bothShared.release();
        await bothShared.promise;
        const vault = await createVault({ masterKeys: keys }).forWorkspace(tx);
        expect(await heldVaultFence(tx)).toBe('shared');
        return vault;
      });
    const [a, b] = await Promise.all([create(), create()]);
    const plain = Buffer.from('same winning DEK');
    for (const [writer, reader] of [
      [a, b],
      [b, a],
    ] as const) {
      const ciphertext = writer.encrypt('connections', 'credentials_enc', ws, plain);
      expect(reader.decrypt('connections', 'credentials_enc', ws, ciphertext)).toEqual(plain);
    }
    await h.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.workspaceKeys)).toHaveLength(1);
      expect(await tx.select().from(schema.vaultCanary)).toHaveLength(1);
    });
    expect((await checkCanaries(h.db, keys)).every((status) => status.ok)).toBe(true);
  });

  it.each(['open', 'check'] as const)(
    '%s rechecks the key after concurrent initialization',
    async (operation) => {
      const ws = await seedWorkspace(h.system);
      const guardReached = gate(),
        resumeGuard = gate();
      const observedDb: TenantDb = {
        ...h.db,
        tenant: (workspaceId, fn) =>
          h.db.tenant(workspaceId, (tx) => {
            if (workspaceId !== ws) return fn(tx);
            let delayGuard = true;
            const observed = new Proxy(tx, {
              get(target, property, receiver) {
                if (property === 'execute')
                  return async (query: Parameters<TenantTx['execute']>[0]) => {
                    if (
                      delayGuard &&
                      new PgDialect()
                        .sqlToQuery(typeof query === 'string' ? sql.raw(query) : query.getSQL())
                        .sql.startsWith('select 1 from')
                    ) {
                      delayGuard = false;
                      guardReached.release();
                      await resumeGuard.promise;
                    }
                    return target.execute(query);
                  };
                return Reflect.get(target, property, receiver);
              },
            });
            return fn(observed);
          }),
      };
      const lateReader =
        operation === 'open'
          ? observedDb.tenant(ws, (tx) => createVault({ masterKeys: keys }).forWorkspace(tx))
          : checkCanaries(observedDb, keys);
      try {
        await guardReached.promise;
        const winner = await h.db.tenant(ws, (tx) =>
          createVault({ masterKeys: keys }).forWorkspace(tx),
        );
        resumeGuard.release();
        const reader = await lateReader;
        if (Array.isArray(reader)) {
          expect(reader.every((status) => status.ok)).toBe(true);
        } else {
          const plain = Buffer.from('concurrently committed canary');
          const ciphertext = winner.encrypt('connections', 'credentials_enc', ws, plain);
          expect(reader.decrypt('connections', 'credentials_enc', ws, ciphertext)).toEqual(plain);
        }
      } finally {
        resumeGuard.release();
        await lateReader;
      }
    },
  );

  it('initializes eagerly under exclusive and reuses that mode for handles', async () => {
    const ws = await seedWorkspace(h.system);
    await h.db.tenant(ws, async (tx) => {
      await ensureWorkspaceKey(tx, keys);
      expect(await heldVaultFence(tx)).toBe('exclusive');
      await createVault({ masterKeys: keys }).forWorkspace(tx);
      expect(await tx.select().from(schema.workspaceKeys)).toHaveLength(1);
      expect(await tx.select().from(schema.vaultCanary)).toHaveLength(1);
    });
  });
});
