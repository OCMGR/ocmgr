import { lockWorkspace, schema, tryLockWorkspace } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { mergePieceLifecycle, readPieceStore, writePieceStore } from '../src/piece-store.js';
import { redactMember } from '../src/redact.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
const lifecycle = (store: Record<string, unknown>) => ({
  previous: {},
  lifecycle: store,
  config: { enabled: true },
});

describe.skipIf(databaseUrl() === null)('piece lifecycle connection fence', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('merges different connections concurrently, including their first state rows', async () => {
    const ws = await seedWorkspace(t.system);
    const a = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const b = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const release = gate();
    let held = false;
    const first = t.db.tenant(ws, async (tx) => {
      await mergePieceLifecycle(tx, a, lifecycle({ subscription: 'a' }));
      held = true;
      await release.promise;
    });
    try {
      await vi.waitFor(() => expect(held).toBe(true));
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout = '2s'`);
        expect(await mergePieceLifecycle(tx, b, lifecycle({ subscription: 'b' }))).toEqual({
          revision: 1,
          store: { subscription: 'b' },
        });
      });
    } finally {
      release.release();
      await first;
    }
  });

  it('serialises merges for the same connection and reads the preceding committed store', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const release = gate();
    let held = false;
    const first = t.db.tenant(ws, async (tx) => {
      await mergePieceLifecycle(tx, connection, lifecycle({ first: 'subscription' }));
      held = true;
      await release.promise;
    });
    let second: Promise<unknown> | undefined;
    let pid = 0;
    let merged = false;
    try {
      await vi.waitFor(() => expect(held).toBe(true));
      second = t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout = '10s'`);
        const backend = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        pid = backend.rows[0]?.pid ?? 0;
        const result = await mergePieceLifecycle(tx, connection, lifecycle({ second: 'tag' }));
        merged = true;
        return result;
      });
      // Observe an actual row-lock wait, rather than using elapsed time as evidence.
      await vi.waitFor(
        async () => {
          const blocked = await t.superuser.query(
            "select 1 from pg_locks where pid=$1 and locktype='transactionid' and not granted",
            [pid],
          );
          expect(blocked.rowCount).toBe(1);
        },
        { timeout: 5000 },
      );
      expect(merged).toBe(false);
      release.release();
      await first;
      expect(await second).toEqual({
        revision: 2,
        store: { first: 'subscription', second: 'tag' },
      });
      expect(await t.db.tenant(ws, (tx) => readPieceStore(tx, connection))).toMatchObject({
        revision: 2,
        store: { first: 'subscription', second: 'tag' },
      });
    } finally {
      release.release();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
    }
  });

  it('allows foreign-key readers but excludes erasure and credential writers until commit', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const release = gate();
    let held = false;
    const first = t.db.tenant(ws, async (tx) => {
      await mergePieceLifecycle(tx, connection, lifecycle({ subscription: 'vendor' }));
      held = true;
      await release.promise;
    });
    try {
      await vi.waitFor(() => expect(held).toBe(true));
      await t.db.tenant(ws, async (tx) => {
        expect(await tryLockWorkspace(tx, 'exclusive', 'redact')).toBe(false);
        await lockWorkspace(tx, 'shared', 'inbound.commit');
        await tx
          .select({ id: schema.connections.id })
          .from(schema.connections)
          .where(eq(schema.connections.id, connection))
          .for('key share', { noWait: true });
      });
      // The real credential save uses this mode. It must still conflict.
      await expect(
        t.db.tenant(ws, (tx) =>
          tx
            .select({ id: schema.connections.id })
            .from(schema.connections)
            .where(eq(schema.connections.id, connection))
            .for('no key update', { noWait: true }),
        ),
      ).rejects.toThrow();
    } finally {
      release.release();
      await first;
    }
  });

  it('rejects a lifecycle result from a superseded grant without changing the store', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) => seedConnection(tx));
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ routingScopeGeneration: 2 })
        .where(eq(schema.connections.id, connection)),
    );
    await expect(
      t.db.tenant(ws, (tx) =>
        mergePieceLifecycle(tx, connection, {
          ...lifecycle({ subscription: 'old grant' }),
          grantGeneration: 1,
        }),
      ),
    ).rejects.toThrow('authorization changed');
    expect(await t.db.tenant(ws, (tx) => readPieceStore(tx, connection))).toMatchObject({
      revision: 0,
      store: {},
    });
  });

  it('does not restore an erased actor from a lifecycle response collected before erasure', async () => {
    const ws = await seedWorkspace(t.system);
    const stale = {
      'slack:actors': { entries: { UERASE: { human: true }, UKEEP: { human: true } } },
    };
    const { connection, memberId } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'slack');
      const identity = await seedIdentity(tx, connection, { externalId: 'UERASE' });
      await writePieceStore(tx, connection, 0, stale);
      return { connection, memberId: identity.memberId };
    });
    await redactMember(t.db, ws, { memberId, reason: 'Test lifecycle erasure ordering' });
    await t.db.tenant(ws, (tx) => mergePieceLifecycle(tx, connection, lifecycle(stale)));
    const current = await t.db.tenant(ws, (tx) => readPieceStore(tx, connection));
    expect(current.store['slack:actors']).toEqual({ entries: { UKEEP: { human: true } } });
    expect(current.revision).toBe(3);
  });
});
